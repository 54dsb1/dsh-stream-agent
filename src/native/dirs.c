/* Directory builtins. The live working directory is entry zero. The remaining
 * names live in DIRSTACK so child shells inherit the same order as the parent. */
#include "sb.h"
#include <string.h>
#include <stdlib.h>

static int cd_path(Shell *sh, const char *name) {
  /* Do not search CDPATH for an absolute path, . or .. */
  size_t first = strcspn(name, "/\\");
  if (!first || name[1] == ':' || (first == 1 && name[0] == '.') ||
      (first == 2 && !strncmp(name, "..", 2))) return 0;
  const char *p = sb_var_get(sh, "CDPATH");
  while (p && *p) {
    const char *q = strchr(p, ':');
    if (q == p + 1 && (q[1] == '/' || q[1] == '\\') &&
        ((p[0] >= 'a' && p[0] <= 'z') || (p[0] >= 'A' && p[0] <= 'Z')))
      q = strchr(q + 1, ':');
    size_t n = q ? (size_t)(q - p) : strlen(p);
    if (!n) {
      if (sb_chdir(name)) return 1;
    } else if (sb_chdir(sb_strfmt("%.*s/%s", (int)n, p, name))) return 2;
    p = q ? q + 1 : NULL;
  }
  return 0;
}

static int enter(Shell *sh, IO *io, const char *cmd, const char *name, int print) {
  char *old = sb_getcwd();
  int hit = cd_path(sh, name);
  if (!hit && !sb_chdir(name)) {
    io_eprintf(io, "%s: %s: No such file or directory\n", cmd, name);
    return 1;
  }
  char *now = sb_getcwd();
  sb_var_set(sh, "OLDPWD", old, 1);
  sb_var_set(sh, "PWD", now, 1);
  sb_array_set(sh, "DIRSTACK", 0, now);
  if (print || hit == 2) io_printf(io, "%s\n", now);
  return 0;
}

int bi_cd(Shell *sh, char **argv, int argc, IO *io) {
  int i = 1;
  for (; i < argc; i++) {
    if (!strcmp(argv[i], "--")) { i++; break; }
    if (!strcmp(argv[i], "-L") || !strcmp(argv[i], "-P")) continue;
    if (argv[i][0] == '-' && argv[i][1]) {
      io_eprintf(io, "cd: %s: invalid option\n", argv[i]);
      return 2;
    }
    break;
  }
  if (argc - i > 1) { io_ewrites(io, "cd: too many arguments\n"); return 1; }
  int back = i < argc && !strcmp(argv[i], "-");
  const char *var = back ? "OLDPWD" : "HOME";
  const char *target = (i == argc || back) ? sb_var_get(sh, var) : argv[i];
  if (!target) { io_eprintf(io, "cd: %s not set\n", var); return 1; }
  return enter(sh, io, "cd", target, back);
}

static const char *display_path(const char *dir, const char *home) {
  const char *original = dir;
  if (!home || !home[0] || !strcmp(home, "/")) return dir;
  /* PWD is a Windows drive path, HOME may use the Git /c/... spelling. */
  if (dir[0] && dir[1] == ':' && home[0] == '/' && home[1] && home[2] == '/' &&
      (dir[0] | 32) == (home[1] | 32)) { dir += 2; home += 2; }
  size_t n = strlen(home);
  return !strncmp(dir, home, n) && (!dir[n] || dir[n] == '/') ?
         sb_strfmt("~%s",dir + n) : original;
}

static void show(Shell *sh, IO *io, char **v, int n, int index, int lines, int verbose, int full) {
  const char *home = full ? NULL : sb_var_get(sh, "HOME");
  for (int i = 0; i < n; i++) {
    if (index >= 0 && index != i) continue;
    if (verbose) io_printf(io, "%2d  ", i);
    io_writes(io, display_path(v[i], home));
    io_writes(io, lines || verbose || index >= 0 || i + 1 == n ? "\n" : " ");
  }
}

int bi_dirs(Shell *sh, char **argv, int argc, IO *io) {
  const char *cmd = argv[0];
  int push = !strcmp(cmd, "pushd"), pop = !strcmp(cmd, "popd");
  int lines = 0, verbose = 0, full = 0, clear = 0, no_cd = 0, literal = 0;
  int i = 1;
  for (; i < argc; i++) {
    const char *s = argv[i];
    if (!strcmp(s, "--")) { i++; literal = 1; break; }
    if (*s != '-' || !s[1] || (s[1] >= '0' && s[1] <= '9')) break;
    if (s[2]) goto usage;
    for (s++; *s; s++) {
      if ((push || pop) && *s == 'n') no_cd = 1;
      else if (push || pop) goto usage;
      else if (*s == 'c') clear = 1;
      else if (*s == 'l') full = 1;
      else if (*s == 'p') lines = 1;
      else if (*s == 'v') verbose = 1;
      else goto usage;
    }
  }
  if (argc - i > 1) goto usage;
  const char *arg = i < argc ? argv[i] : NULL;
  int n = sb_array_len(sh, "DIRSTACK"), k = -1;
  if (n < 1) n = 1;
  if (!literal && arg && (*arg == '+' || *arg == '-') && arg[1] &&
      !arg[1 + strspn(arg + 1, "0123456789")]) {
    long v = strtol(arg + 1, NULL, 10);
    if (v >= n) { io_eprintf(io, "%s: %s: directory stack index out of range\n", cmd, arg); return 1; }
    k = *arg == '+' ? (int)v : n - 1 - (int)v;
  }
  if (!push && arg && k < 0) goto usage;

  /* Copy before committing. A failed chdir never consumes a saved path. */
  char **v = sb_alloc(sizeof(*v) * (size_t)(n + 1));
  v[0] = sb_getcwd();
  int size = 1;
  for (int j = 1; j < n; j++) {
    const char *name = sb_array_get(sh, "DIRSTACK", j);
    if (name) v[size++] = sb_strdup(name);
  }
  n = size;
  if (k >= n) goto usage;
  if (clear) n = 1;
  else if (!push && !pop) { show(sh, io, v, n, k, lines, verbose, full); return 0; }
  else if (push && arg && k < 0) {
    int pos = no_cd ? 1 : 0;
    memmove(v + pos + 1, v + pos, sizeof(*v) * (size_t)(n - pos));
    v[pos] = (char *)arg;
    n++;
  } else if (push && k >= 0) {
    char **next = sb_alloc(sizeof(*v) * (size_t)n);
    for (int j = 0; j < n; j++) next[j] = v[(j + k) % n];
    v = next;
  } else {
    if (n < 2) { io_eprintf(io, "%s: directory stack empty\n", cmd); return 1; }
    if (pop) {
      if (k < 0 || (no_cd && k == 0)) k = no_cd ? 1 : 0;
      memmove(v + k, v + k + 1, sizeof(*v) * (size_t)(n - k - 1));
      n--;
      if (k) no_cd = 1;
    } else {
      char *top = v[0]; v[0] = v[1]; v[1] = top;
    }
  }
  if (!clear && !no_cd && enter(sh, io, cmd, v[0], 0)) return 1;
  v[0] = sb_getcwd();
  sb_array_clear(sh, "DIRSTACK");
  for (int j = 0; j < n; j++) sb_array_set(sh, "DIRSTACK", j, v[j]);
  if (!clear) show(sh, io, v, n, -1, 0, 0, 0);
  return 0;
usage:
  io_eprintf(io, "%s: invalid option or argument\n", cmd);
  return 2;
}

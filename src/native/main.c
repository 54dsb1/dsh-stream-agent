#include "sb.h"
#include <string.h>
#include <stdio.h>
#include <stdlib.h>
#include <wchar.h>
#include <shellapi.h>

/* streambash — native POSIX shell entry point.
 *
 * CLI:
 *   streambash -c 'command' [args...]      run a command string
 *   streambash script.sh [args...]         run a script file
 *   streambash                             read the script from stdin / REPL
 *   --timeout-ms N | --timeout SECONDS     kill the process tree after N
 *   --no-fallback                          never delegate to Git Bash
 *   --sub                                  internal: subshell worker
 *   --print-bash                           print the Git Bash fallback path
 *   --print-native                         print this executable's path
 *   --version
 */

static char *read_file_utf8(const char *path, size_t *len) {
  wchar_t wpath[MAX_PATH * 4];
  if (!sb_expand_path(path, wpath, MAX_PATH * 4)) return NULL;
  HANDLE h = CreateFileW(wpath, GENERIC_READ, FILE_SHARE_READ | FILE_SHARE_WRITE, NULL,
                         OPEN_EXISTING, FILE_ATTRIBUTE_NORMAL, NULL);
  if (h == INVALID_HANDLE_VALUE) return NULL;
  Sbuf b;
  sbuf_init(&b);
  char buf[65536];
  for (;;) {
    DWORD got = 0;
    if (!ReadFile(h, buf, sizeof(buf), &got, NULL) || got == 0) break;
    sbuf_add(&b, buf, got);
  }
  CloseHandle(h);
  if (len != NULL) *len = b.len;
  return sbuf_take(&b);
}

static void print_parse_failure(const char *src, size_t len) {
  (void)src;
  (void)len;
  if (sb_parse_unsupported) {
    io_eprintf(&SB_IO_STD, "streambash: %s\n", sb_parse_error != NULL ? sb_parse_error : "unsupported syntax");
  } else {
    io_eprintf(&SB_IO_STD, "streambash: %s\n", sb_parse_error != NULL ? sb_parse_error : "syntax error");
  }
}

static void run_exit_trap(Shell *sh) {
  if (sh->trap_exit == NULL || sh->trap_exit[0] == 0 || sh->in_subshell) return;
  char *t = sh->trap_exit;
  sh->trap_exit = NULL; /* 防递归 */
  sh->last_status = sh->exit_requested ? sh->exit_code : sh->last_status;
  sh->exit_requested = 0;
  sb_exec_text(sh, t, strlen(t), &SB_IO_STD);
}

static int run_script(Shell *sh, const char *src, size_t len, int allow_fallback);

/* HOME 按 Git Bash 的 POSIX 形式暴露（C:\Users\x → /c/Users/x），
 * 这样 `~` 展开、`~/a:~/b` 与 bash 的输出一致；sb_expand_path 反过来认识
 * /c/ 前缀，不会影响真实的文件访问。 */
static char *posixify_drive_path(const char *p) {
  if (p == NULL || p[0] == 0) return NULL;
  int drive = 0;
  if (p[0] >= 'A' && p[0] <= 'Z') drive = p[0] - 'A' + 'a';
  else if (p[0] >= 'a' && p[0] <= 'z') drive = p[0] - 'a' + 'a';
  else return NULL;
  if (p[1] != ':') return NULL;
  size_t n = strlen(p) + 3;
  char *out = (char *)sb_alloc(n);
  out[0] = '/';
  out[1] = (char)drive;
  size_t k = 2;
  for (size_t i = 2; p[i] != 0 && k + 1 < n; i++) {
    out[k++] = p[i] == '\\' ? '/' : p[i];
  }
  out[k] = 0;
  return out;
}

static int run_script(Shell *sh, const char *src, size_t len, int allow_fallback) {
  int st = sb_exec_text(sh, src, len, &SB_IO_STD);
  if (st >= 0) return st;
  if (sb_parse_unsupported && allow_fallback && !sh->no_fallback) {
    char *bash = sb_find_git_bash();
    if (bash != NULL) {
      io_eprintf(&SB_IO_STD, "[streambash] %s\n", sb_parse_error != NULL ? sb_parse_error : "unsupported syntax");
      io_eprintf(&SB_IO_STD, "[streambash] delegating to Git Bash: %s\n", bash);
      int gst = 0;
      if (sb_run_git_bash(sh,sb_strndup(src,len),sh->pos,sh->npos,&SB_IO_STD,&gst)) return gst;
    }
  }
  print_parse_failure(src, len);
  return 2;
}

int main(void) {
  SetConsoleOutputCP(CP_UTF8);
  SetConsoleCP(CP_UTF8);

  int argc = 0;
  wchar_t **wargv = CommandLineToArgvW(GetCommandLineW(), &argc);
  if (wargv == NULL) {
    io_ewrites(&SB_IO_STD, "streambash: cannot read the command line\n");
    return 127;
  }
  char **argv = (char **)sb_alloc(sizeof(char *) * (size_t)(argc + 1));
  for (int i = 0; i < argc; i++) argv[i] = sb_utf8(wargv[i]);
  LocalFree(wargv);

  const char *command = NULL;
  const char *script_file = NULL;
  int is_sub = 0;
  int allow_fallback = 1;
  DWORD timeout_ms = 0;
  Shell *sh = (Shell *)sb_alloc(sizeof(Shell));
  int i = 1;
  while (i < argc) {
    const char *a = argv[i];
    if (strcmp(a, "--version") == 0) {
      printf("streambash %s\n", SB_VERSION);
      return 0;
    }
    if (strcmp(a, "--print-native") == 0 || strcmp(a, "--print-self") == 0) {
      printf("%s\n", sb_self_path());
      return 0;
    }
    if (strcmp(a, "--print-bash") == 0) {
      char *b = sb_find_git_bash();
      if (b == NULL) return 127;
      printf("%s\n", b);
      return 0;
    }
    if (strcmp(a, "--sub") == 0) { is_sub = 1; i++; continue; }
    if (strcmp(a, "--no-fallback") == 0) { allow_fallback = 0; i++; continue; }
    if (strcmp(a, "-c") == 0) {
      if (i + 1 >= argc) {
        io_ewrites(&SB_IO_STD, "streambash: -c needs a command\n");
        return 2;
      }
      command = argv[i + 1];
      i += 2;
      continue;
    }
    if (strcmp(a, "--timeout-ms") == 0 && i + 1 < argc) {
      timeout_ms = (DWORD)strtoul(argv[i + 1], NULL, 10);
      i += 2;
      continue;
    }
    if (strcmp(a, "--timeout") == 0 && i + 1 < argc) {
      double sec = atof(argv[i + 1]);
      if (sec > 0) timeout_ms = (DWORD)(sec * 1000.0);
      i += 2;
      continue;
    }
    if (strcmp(a, "--") == 0) {
      i++;
      if (!command && i<argc) script_file=argv[i++];
      break;
    }
    if (command) break;
    if ((a[0]=='-' || a[0]=='+') && a[1]) {
      int on=a[0]=='-',cmd=0;
      for (const char *p=a+1;*p;p++) {
        if (*p=='c' && on) { cmd=1; continue; }
        if (*p=='o') {
          if (++i>=argc || sb_option(sh,argv[i],0,on,&SB_IO_STD)) return 2;
        } else if (sb_option(sh,NULL,*p,on,&SB_IO_STD)) return 2;
      }
      if (cmd) {
        if (++i>=argc) return 2;
        command=argv[i];
      }
      i++;
      continue;
    }
    script_file = a;
    i++;
    break;
  }


  sh->arg0 = sb_strdup(script_file != NULL ? script_file : "streambash");
  sh->last_status = 0;
  sh->no_fallback = !allow_fallback;

  /* import environment */
  wchar_t *envblock = GetEnvironmentStringsW();
  if (envblock != NULL) {
    int count = 0;
    for (wchar_t *p = envblock; *p != 0; p += wcslen(p) + 1) count++;
    wchar_t **envp = (wchar_t **)sb_alloc(sizeof(wchar_t *) * (size_t)(count + 1));
    int k = 0;
    for (wchar_t *p = envblock; *p != 0; p += wcslen(p) + 1) envp[k++] = p;
    sb_import_env(sh, envp, k);
    FreeEnvironmentStringsW(envblock);
  }
  sb_var_set(sh, "IFS", " \t\n", 0);
  sb_var_set(sh, "OPTIND", "1", 0);
  char *cwd = sb_getcwd();
  sb_var_set(sh, "PWD", cwd, 1);
  const char *home = sb_var_get(sh, "HOME");
  if (home == NULL || home[0] == 0) {
    const char *up = sb_getenv("USERPROFILE");
    if (up != NULL) sb_var_set(sh, "HOME", up, 1);
  }
  home = sb_var_get(sh, "HOME");
  char *home_posix = posixify_drive_path(home);
  if (home_posix != NULL) sb_var_set(sh, "HOME", home_posix, 1);
  const char *shlvl = sb_var_get(sh, "SHLVL");
  long lvl = shlvl != NULL ? strtol(shlvl, NULL, 10) : 0;
  sb_var_set(sh, "SHLVL", sb_strfmt("%ld", lvl + 1), 1);

  sb_init_job(sh);
  if (timeout_ms > 0) sb_set_deadline(sh, timeout_ms);

  /* positional parameters：bash -c 'cmd' name a b → $0=name, $1=a, $2=b */
  int pstart = i;
  if (command != NULL && pstart < argc) {
    sh->arg0 = sb_strdup(argv[pstart]);
    pstart++;
  }
  int pcount = argc - pstart;
  if (pcount > 0) {
    char **pos = (char **)sb_alloc(sizeof(char *) * (size_t)pcount);
    for (int k2 = 0; k2 < pcount; k2++) pos[k2] = argv[pstart + k2];
    sb_set_pos(sh, pos, pcount);
  }

  if (is_sub) {
    sb_sub_init(sh);
    const char *funcs = sb_getenv("__SB_FUNCS");
    if (sb_getenv("STREAMBASH_DEBUG") != NULL) {
      io_eprintf(&SB_IO_STD, "[sb] sub main cmd='%s' funcs='%s'\n",
                 command != NULL ? command : "(null)", funcs != NULL ? funcs : "(null)");
    }
    char *body = command != NULL ? sb_strdup(command) : sb_strdup("");
    if (funcs != NULL && funcs[0] != 0) {
      int saved = sh->last_status;
      int loaded = run_script(sh, funcs, strlen(funcs), 0);
      if (loaded) return loaded;
      sh->last_status = saved;
    }
    int st = run_script(sh, body, strlen(body), 0);
    if (sh->exit_requested) st = sh->exit_code;
    run_exit_trap(sh);
    sb_close_job(sh);
    return st;
  }

  if (command != NULL) {
    int st = run_script(sh, command, strlen(command), allow_fallback);
    if (sh->exit_requested) st = sh->exit_code;
    if (sh->timed_out) st = 124;
    run_exit_trap(sh);
    sb_close_job(sh);
    return st;
  }

  if (script_file != NULL) {
    size_t len = 0;
    char *src = read_file_utf8(script_file, &len);
    if (src == NULL) {
      io_eprintf(&SB_IO_STD, "streambash: %s: cannot read script\n", script_file);
      return 127;
    }
    int st = run_script(sh, src, len, allow_fallback);
    if (sh->exit_requested) st = sh->exit_code;
    if (sh->timed_out) st = 124;
    run_exit_trap(sh);
    sb_close_job(sh);
    return st;
  }

  /* No -c / script: if stdin is a console, REPL; otherwise read stdin. */
  HANDLE stdin_h = GetStdHandle(STD_INPUT_HANDLE);
  DWORD mode = 0;
  if (GetConsoleMode(stdin_h, &mode)) {
    sh->interactive = 1;
    const char *ps1 = sb_var_get(sh, "PS1");
    if (ps1 == NULL) ps1 = "streambash$ ";
    for (;;) {
      io_writes(&SB_IO_STD, ps1);
      Sbuf line;
      sbuf_init(&line);
      if (!sb_read_line(&SB_IO_STD, &line)) { sbuf_addc(&line, 0); break; }
      char *src = sbuf_take(&line);
      if (src[0] == 0) continue;
      int st = run_script(sh, src, strlen(src), allow_fallback);
      sh->last_status = st;
      if (sh->exit_requested) break;
    }
    int st = sh->exit_requested ? sh->exit_code : sh->last_status;
    run_exit_trap(sh);
    sb_close_job(sh);
    return st;
  }

  size_t len = 0;
  char *src = io_read_all(&SB_IO_STD, &len);
  int st = run_script(sh, src, len, allow_fallback);
  if (sh->exit_requested) st = sh->exit_code;
  if (sh->timed_out) st = 124;
  run_exit_trap(sh);
  sb_close_job(sh);
  return st;
}

#include "sb.h"
#include <string.h>
#include <stdio.h>
#include <stdlib.h>

/* --------------------------------------------------------------- locals */

int sb_locals_mark(Shell *sh) { return sh->nlocals; }

void sb_locals_restore(Shell *sh, int mark) {
  while (sh->nlocals > mark) {
    LocalSave *l = &sh->locals[sh->nlocals - 1];
    if (l->had) sb_var_set(sh, l->name, l->value, -1);
    else sb_var_unset(sh, l->name);
    sh->nlocals--;
  }
}

static void local_save(Shell *sh, const char *name) {
  if (sh->nlocals + 1 >= sh->lcap) {
    int cap = sh->lcap == 0 ? 16 : sh->lcap * 2;
    LocalSave *next = (LocalSave *)sb_alloc(sizeof(LocalSave) * (size_t)cap);
    if (sh->nlocals > 0) memcpy(next, sh->locals, sizeof(LocalSave) * (size_t)sh->nlocals);
    sh->locals = next;
    sh->lcap = cap;
  }
  const char *old = sb_var_get(sh, name);
  sh->locals[sh->nlocals].name = sb_strdup(name);
  sh->locals[sh->nlocals].had = old != NULL;
  sh->locals[sh->nlocals].value = old != NULL ? sb_strdup(old) : NULL;
  sh->nlocals++;
}

/* --------------------------------------------------------------- helpers */

static int parse_long(const char *s, long *out) {
  char *end = NULL;
  long v = strtol(s, &end, 10);
  if (end == s || (end != NULL && *end != 0)) return 0;
  *out = v;
  return 1;
}

/* Decode backslash escapes into `out`.  `stop` is set when \c is seen. */
static void decode_escapes(const char *s, Sbuf *out, int *stop) {
  for (size_t i = 0; s[i] != 0; i++) {
    if (s[i] != '\\') { sbuf_addc(out, s[i]); continue; }
    i++;
    if (s[i] == 0) break;
    switch (s[i]) {
      case 'a': sbuf_addc(out, '\a'); break;
      case 'b': sbuf_addc(out, '\b'); break;
      case 'e': sbuf_addc(out, 27); break;
      case 'f': sbuf_addc(out, '\f'); break;
      case 'n': sbuf_addc(out, '\n'); break;
      case 'r': sbuf_addc(out, '\r'); break;
      case 't': sbuf_addc(out, '\t'); break;
      case 'v': sbuf_addc(out, '\v'); break;
      case '\\': sbuf_addc(out, '\\'); break;
      case '"': sbuf_addc(out, '"'); break;
      case '\'': sbuf_addc(out, '\''); break;
      case 'c': if (stop != NULL) *stop = 1; return;
      case 'x': {
        int v = 0, k = 0;
        while (k < 2 && s[i + 1] != 0) {
          char h = s[i + 1];
          int d = (h >= '0' && h <= '9') ? h - '0'
                : (h >= 'a' && h <= 'f') ? h - 'a' + 10
                : (h >= 'A' && h <= 'F') ? h - 'A' + 10 : -1;
          if (d < 0) break;
          v = v * 16 + d;
          i++; k++;
        }
        sbuf_addc(out, (char)v);
        break;
      }
      case '0': case '1': case '2': case '3':
      case '4': case '5': case '6': case '7': {
        int v = s[i] - '0', k = 1;
        while (k < 3 && s[i + 1] >= '0' && s[i + 1] <= '7') { v = v * 8 + (s[i + 1] - '0'); i++; k++; }
        sbuf_addc(out, (char)v);
        break;
      }
      default: sbuf_addc(out, s[i]); break;
    }
  }
}

/* -------------------------------------------------------------- builtins */

static int bi_true(Shell *sh, char **argv, int argc, IO *io) {
  (void)sh; (void)argv; (void)argc; (void)io;
  return 0;
}

/* wait [pid]：只跟踪最近一个后台任务（作业控制不是目标，够 `cmd & wait` 用）。 */
static int wait_job(Shell *sh, int index) {
  DWORD pid = sh->jobs[index];
  sh->jobs[index] = sh->jobs[--sh->njobs];
  int st = 0;
  return sb_wait(sh, pid, &st) == 0 ? st : 124;
}

static int bi_wait(Shell *sh, char **argv, int argc, IO *io) {
  int st = 0;
  if (argc == 1) {
    while (sh->njobs) {
      wait_job(sh, sh->njobs - 1);
      if (sh->timed_out) return 124;
    }
    return 0;
  }
  for (int i = 1; i < argc; ++i) {
    if (!*argv[i] || strspn(argv[i], "0123456789") != strlen(argv[i])) {
      io_eprintf(io, "wait: invalid process id: %s\n", argv[i]);
      return 2;
    }
    DWORD pid = strtoul(argv[i], NULL, 10);
    int j = 0;
    while (j < sh->njobs && sh->jobs[j] != pid) j++;
    if (j == sh->njobs) {
      io_eprintf(io, "wait: %s is not a child of this shell\n", argv[i]);
      st = 127;
    } else st = wait_job(sh, j);
  }
  return st;
}

static int bi_false(Shell *sh, char **argv, int argc, IO *io) {
  (void)sh; (void)argv; (void)argc; (void)io;
  return 1;
}

static int bi_echo(Shell *sh, char **argv, int argc, IO *io) {
  (void)sh;
  int nl = 1, esc = 0;
  int i = 1;
  while (i < argc && argv[i][0] == '-' && argv[i][1] != 0) {
    int ok = 1;
    for (const char *p = argv[i] + 1; *p != 0; p++) {
      if (*p == 'n') nl = 0;
      else if (*p == 'e') esc = 1;
      else if (*p == 'E') esc = 0;
      else { ok = 0; break; }
    }
    if (!ok) break;
    i++;
  }
  Sbuf b;
  sbuf_init(&b);
  for (int k = i; k < argc; k++) {
    if (k > i) sbuf_addc(&b, ' ');
    if (esc) {
      int stop = 0;
      decode_escapes(argv[k], &b, &stop);
      if (stop) { nl = 0; break; }
    } else {
      sbuf_adds(&b, argv[k]);
    }
  }
  if (nl) sbuf_addc(&b, '\n');
  io_write(io, b.p, b.len);
  free(b.p);
  return 0;
}

static int bi_printf(Shell *sh, char **argv, int argc, IO *io) {
  (void)sh;
  if (argc < 2) {
    io_ewrites(io, "printf: usage: printf format [arguments]\n");
    return 2;
  }
  const char *fmt = argv[1];
  int ai = 2;
  Sbuf out;
  sbuf_init(&out);
  int rc = 0;
  for (;;) {
    int consumed = 0;
    for (size_t i = 0; fmt[i] != 0; i++) {
      char c = fmt[i];
      if (c == '\\') {
        if (fmt[i + 1] == 0) { sbuf_addc(&out, '\\'); continue; }
        /* 一个转义可能不止两字节：\xHH / \0NNN / \uHHHH / \UHHHHHHHH。
         * 旧实现只把 `\x` 两字节交给解码器，hex 数字被当成普通文本，
         * printf '\xc3\xa9' 因而输出字面量。 */
        size_t elen = 2;
        char e = fmt[i + 1];
        if (e == 'x') {
          elen = 2;
          while (elen < 4 && fmt[i + elen] != 0 && strchr("0123456789abcdefABCDEF", fmt[i + elen]) != NULL) elen++;
        } else if (e >= '0' && e <= '7') {
          elen = 2;
          while (elen < 4 && fmt[i + elen] >= '0' && fmt[i + elen] <= '7') elen++;
        } else if (e == 'u') {
          elen = 2;
          while (elen < 6 && fmt[i + elen] != 0 && strchr("0123456789abcdefABCDEF", fmt[i + elen]) != NULL) elen++;
        } else if (e == 'U') {
          elen = 2;
          while (elen < 10 && fmt[i + elen] != 0 && strchr("0123456789abcdefABCDEF", fmt[i + elen]) != NULL) elen++;
        }
        char *seq = sb_strndup(fmt + i, elen);
        Sbuf tmp;
        sbuf_init(&tmp);
        decode_escapes(seq, &tmp, NULL);
        sbuf_add(&out, tmp.p, tmp.len);
        free(tmp.p);
        i += elen - 1;
        continue;
      }
      if (c != '%') { sbuf_addc(&out, c); continue; }
      if (fmt[i + 1] == '%') { sbuf_addc(&out, '%'); i++; continue; }
      size_t start = i;
      i++;
      char spec[32];
      while (fmt[i] && strchr("-+ #0",fmt[i])) i++;
      for (int field = 0; field < 2; field++) {
        unsigned width = 0;
        while (fmt[i] >= '0' && fmt[i] <= '9') {
          width = width * 10 + (unsigned)(fmt[i++] - '0');
          if (width > 1048576) goto bad_format;
        }
        if (field || fmt[i] != '.') break;
        i++;
      }
      char conv = fmt[i];
      size_t sp = i - start;
      if (sp > sizeof(spec)-4 || !conv || !strchr("sbcdiuxXofeg",conv)) goto bad_format;
      memcpy(spec,fmt+start,sp);
      if (strchr("diuxXo",conv)) { spec[sp++] = 'l'; spec[sp++] = 'l'; }
      spec[sp++] = conv == 'b' ? 's' : conv;
      spec[sp] = 0;
      const char *arg = ai < argc ? argv[ai] : "";
      if (ai < argc) { ai++; consumed = 1; }
      switch (conv) {
        case 's': sbuf_addf(&out, spec, arg); break;
        case 'b': {
          Sbuf tmp;
          sbuf_init(&tmp);
          int stop = 0;
          decode_escapes(arg, &tmp, &stop);
          if (sp == 2) { if (tmp.len) sbuf_add(&out,tmp.p,tmp.len); }
          else sbuf_addf(&out,spec,tmp.p ? tmp.p : "");
          free(tmp.p);
          if (stop) goto done;
          break;
        }
        case 'c': sbuf_addf(&out, spec, (int)(unsigned char)arg[0]); break;
        case 'd': case 'i': sbuf_addf(&out, spec, strtoll(arg,NULL,0)); break;
        case 'u': case 'x': case 'X': case 'o': sbuf_addf(&out, spec, strtoull(arg,NULL,0)); break;
        default: sbuf_addf(&out, spec, atof(arg)); break;
      }
    }
    if (ai >= argc || !consumed) break;
  }
  goto done;
bad_format:
  io_ewrites(io, "printf: invalid or excessive format\n");
  rc = 1;
done:
  io_write(io, out.p == NULL ? "" : out.p, out.len);
  free(out.p);
  return rc;
}

static int bi_pwd(Shell *sh, char **argv, int argc, IO *io) {
  (void)sh; (void)argv; (void)argc;
  char *cwd = sb_getcwd();
  io_printf(io, "%s\n", cwd);
  return 0;
}

static int bi_cd(Shell *sh, char **argv, int argc, IO *io) {
  const char *target = NULL;
  int print = 0;
  if (argc < 2) target = sb_var_get(sh, "HOME");
  else if (strcmp(argv[1], "-") == 0) { target = sb_var_get(sh, "OLDPWD"); print = 1; }
  else target = argv[1];
  if (target == NULL || target[0] == 0) {
    io_ewrites(io, "cd: HOME not set\n");
    return 1;
  }
  char *old = sb_getcwd();
  if (!sb_chdir(target)) {
    io_eprintf(io, "cd: %s: no such directory\n", target);
    return 1;
  }
  char *now = sb_getcwd();
  sb_var_set(sh, "OLDPWD", old, 1);
  sb_var_set(sh, "PWD", now, 1);
  if (print) io_printf(io, "%s\n", now);
  return 0;
}

static int bi_export(Shell *sh, char **argv, int argc, IO *io) {
  int i = 1;
  if (i < argc && strcmp(argv[i], "-p") == 0) {
    for (int k = 0; k < sh->nvars; k++) {
      if (sh->vars[k].exported) io_printf(io, "export %s='%s'\n", sh->vars[k].name, sh->vars[k].value);
    }
    return 0;
  }
  if (i < argc && strcmp(argv[i], "-f") == 0) return 0;
  if (i < argc && strcmp(argv[i], "-n") == 0) {
    i++;
    for (; i < argc; i++) sb_var_export(sh, argv[i], 0);
    return 0;
  }
  for (; i < argc; i++) {
    char *eq = strchr(argv[i], '=');
    if (eq != NULL) {
      char *name = sb_strndup(argv[i], (size_t)(eq - argv[i]));
      sb_var_set(sh, name, eq + 1, 1);
    } else {
      if (sb_var_get(sh, argv[i]) == NULL) sb_var_set(sh, argv[i], "", 1);
      else sb_var_export(sh, argv[i], 1);
    }
  }
  return 0;
}

static int bi_unset(Shell *sh, char **argv, int argc, IO *io) {
  (void)io;
  int funcs = 0;
  int i = 1;
  if (i < argc && strcmp(argv[i], "-f") == 0) { funcs = 1; i++; }
  else if (i < argc && strcmp(argv[i], "-v") == 0) i++;
  for (; i < argc; i++) {
    if (funcs) {
      for (int k = 0; k < sh->nfuncs; k++) {
        if (strcmp(sh->funcs[k].name, argv[i]) == 0) {
          memmove(&sh->funcs[k], &sh->funcs[k + 1], sizeof(Func) * (size_t)(sh->nfuncs - k - 1));
          sh->nfuncs--;
          break;
        }
      }
    } else {
      const char *open=strchr(argv[i],'[');
      if (!open) { sb_var_unset(sh,argv[i]); continue; }
      size_t len=strlen(open);
      if (len<3 || open[len-1]!=']' || !sb_var_is_name(argv[i],open-argv[i])) {
        io_eprintf(io,"unset: invalid subscript: %s\n",argv[i]); return 1;
      }
      char *name=sb_strndup(argv[i],open-argv[i]);
      if (len==3 && (open[1]=='*'||open[1]=='@')) { sb_var_unset(sh,name); continue; }
      char *value=sb_eval_arith_text(sh,sb_strndup(open+1,len-2));
      if (sh->exit_requested || !value) return 1;
      long idx=strtol(value,NULL,10);
      int size=sb_array_len(sh,name);
      if (idx<0) idx+=size;
      if (idx<0) { io_eprintf(io,"unset: invalid subscript: %s\n",argv[i]); return 1; }
      if (idx>=size) continue;
      SbArray *array=NULL;
      for (int k=0;k<sh->narrays;k++) if (!strcmp(name,sh->arrays[k].name)) array=&sh->arrays[k];
      if (!array || !array->n) sb_var_unset(sh,name);
      else {
        array->vals[idx]=NULL;
        while (array->n && !array->vals[array->n-1]) array->n--;
      }
    }
  }
  return 0;
}

static int bi_set(Shell *sh, char **argv, int argc, IO *io) {
  int i = 1;
  int saw_option = 0, saw_dashdash = 0;
  while (i < argc) {
    const char *a = argv[i];
    if (strcmp(a, "--") == 0) { i++; saw_dashdash = 1; break; }
    if (strcmp(a, "-o") == 0 || strcmp(a, "+o") == 0) {
      int on = a[0] == '-';
      if (i + 1 < argc) {
        if (strcmp(argv[i + 1], "pipefail") == 0) sh->opt_pipefail = on;
        else if (strcmp(argv[i + 1], "errexit") == 0) sh->opt_e = on;
        else if (strcmp(argv[i + 1], "nounset") == 0) sh->opt_u = on;
        else if (strcmp(argv[i + 1], "xtrace") == 0) sh->opt_x = on;
        else { io_eprintf(io, "set: %s: invalid option name\n", argv[i + 1]); return 2; }
        i += 2;
      } else {
        /* `set -o` 无参数：打印开关状态（bash 的完整列表较长，这里给常用项）。 */
        if (on) {
          io_printf(io, "errexit\t%s\n", sh->opt_e ? "on" : "off");
          io_printf(io, "nounset\t%s\n", sh->opt_u ? "on" : "off");
          io_printf(io, "pipefail\t%s\n", sh->opt_pipefail ? "on" : "off");
          io_printf(io, "xtrace\t%s\n", sh->opt_x ? "on" : "off");
        }
        i++;
      }
      saw_option = 1;
      continue;
    }
    if ((a[0] == '-' || a[0] == '+') && a[1] != 0) {
      int on = a[0] == '-';
      for (const char *p = a + 1; *p != 0; p++) {
        if (*p == 'e') sh->opt_e = on;
        else if (*p == 'u') sh->opt_u = on;
        else if (*p == 'x') sh->opt_x = on;
        else { io_eprintf(io, "set: unknown option -%c\n", *p); return 2; }
      }
      saw_option = 1;
      i++;
      continue;
    }
    break;
  }
  if (saw_dashdash || i < argc) {
    /* `set --` 清空位置参数且无输出；`set -- a b` 重设。 */
    if (i < argc) sb_set_pos(sh, argv + i, argc - i);
    else { sh->npos = 0; sh->pos = NULL; }
    return 0;
  }
  if (!saw_option) {
    for (int k = 0; k < sh->nvars; k++) {
      io_printf(io, "%s=%s\n", sh->vars[k].name, sh->vars[k].value);
    }
  }
  return 0;
}

static int bi_shift(Shell *sh, char **argv, int argc, IO *io) {
  long n = 1;
  if (argc >= 2 && !parse_long(argv[1], &n)) {
    io_ewrites(io, "shift: numeric argument required\n");
    return 2;
  }
  if (n < 0) n = 0;
  if (n > sh->npos) {
    io_ewrites(io, "shift: shift count out of range\n");
    return 1;
  }
  sh->pos += n;
  sh->npos -= (int)n;
  return 0;
}

static int bi_exit(Shell *sh, char **argv, int argc, IO *io) {
  long code = sh->last_status;
  if (argc >= 2 && !parse_long(argv[1], &code)) {
    io_ewrites(io, "exit: numeric argument required\n");
    code = 2;
  }
  sh->exit_requested = 1;
  sh->exit_code = (int)(code & 0xff);
  return sh->exit_code;
}

static int bi_return(Shell *sh, char **argv, int argc, IO *io) {
  long code = sh->last_status;
  if (argc >= 2 && !parse_long(argv[1], &code)) {
    io_ewrites(io, "return: numeric argument required\n");
    code = 2;
  }
  sh->has_return = 1;
  sh->func_return = (int)(code & 0xff);
  return sh->func_return;
}

static int bi_break(Shell *sh, char **argv, int argc, IO *io) {
  long n = 1;
  if (argc >= 2 && !parse_long(argv[1], &n)) {
    io_ewrites(io, "break: numeric argument required\n");
    return 2;
  }
  if (n < 1) { io_ewrites(io, "break: only positive counts are allowed\n"); return 2; }
  if (sh->loop_depth == 0) {
    io_ewrites(io, "break: only meaningful in a `for', `while', or `until' loop\n");
    return 0; /* 不终止后续列表 */
  }
  if (n > sh->loop_depth) n = sh->loop_depth;
  sh->loop_break = (int)n;
  return 0;
}

static int bi_continue(Shell *sh, char **argv, int argc, IO *io) {
  long n = 1;
  if (argc >= 2 && !parse_long(argv[1], &n)) {
    io_ewrites(io, "continue: numeric argument required\n");
    return 2;
  }
  if (n < 1) { io_ewrites(io, "continue: only positive counts are allowed\n"); return 2; }
  if (sh->loop_depth == 0) {
    io_ewrites(io, "continue: only meaningful in a `for', `while', or `until' loop\n");
    return 0;
  }
  if (n > sh->loop_depth) n = sh->loop_depth;
  sh->loop_break = -(int)n;
  return 0;
}

static int bi_read(Shell *sh, char **argv, int argc, IO *io) {
  IO selected = *io;
  int raw = 0;
  int i = 1;
  const char *prompt = NULL;
  while (i < argc && argv[i][0] == '-') {
    if (strcmp(argv[i], "-r") == 0) { raw = 1; i++; continue; }
    if (strcmp(argv[i], "-p") == 0 && i + 1 < argc) { prompt = argv[i + 1]; i += 2; continue; }
    if (strcmp(argv[i], "-s") == 0) { i++; continue; }
    if (!strncmp(argv[i], "-u", 2)) {
      char *arg = argv[i] + 2;
      if (!*arg && ++i < argc) arg = argv[i];
      if (!*arg || strspn(arg,"0123456789") != strlen(arg)) return 2;
      long fd = strtol(arg, NULL, 10);
      if (fd > 15) return 1;
      selected.in = fd == 0 ? io->in : fd == 1 ? io->out : fd == 2 ? io->err : sh->pfd[fd];
      if (!selected.in) return 1;
      io = &selected;
      i++; continue;
    }
    break;
  }
  if (prompt != NULL && sh->interactive) io_writes(io, prompt);
  for (int k = i; k < argc; ++k) if (!sb_var_is_name(argv[k], strlen(argv[k]))) {
    io_eprintf(io, "read: invalid name: %s\n", argv[k]);
    return 2;
  }
  Sbuf line;
  sbuf_init(&line);
  int status = sb_read_line(io,&line)==1 ? 0 : 1;
  if (!raw) {
    Sbuf more={0};
    while (!status && line.len) {
      size_t end=line.len;
      while (end && line.p[end-1]=='\\') end--;
      if (!((line.len-end)&1)) break;
      line.p[--line.len]=0;
      status=sb_read_line(io,&more)==1 ? 0 : 1;
      sbuf_add(&line,more.p,more.len);
    }
    free(more.p);
  }
  char *text = sbuf_take(&line);
  size_t len = strlen(text);
  unsigned char *escaped = NULL;
  if (!raw && strchr(text, '\\')) {
    escaped = sb_alloc(len + 1);
    size_t dst = 0;
    for (size_t src = 0; src < len; ++src) {
      if (text[src] == '\\' && src + 1 < len) {
        escaped[dst] = 1;
        src++;
      }
      text[dst++] = text[src];
    }
    text[dst] = 0;
    len = dst;
  }
  if (i == argc) {
    sb_var_set(sh, "REPLY", text, -1);
    return status;
  }
  const char *ifs = sb_var_get(sh, "IFS");
  if (ifs == NULL) ifs = " \t\n";
  size_t pos = 0;
  for (; i < argc; ++i) {
    while (pos < len && (!escaped || !escaped[pos]) && strchr(ifs, text[pos]) && strchr(" \t",text[pos])) pos++;
    size_t start = pos;
    if (i == argc-1) {
      pos = len;
      while (pos > start && (!escaped || !escaped[pos-1]) && strchr(ifs,text[pos-1]) && strchr(" \t",text[pos-1])) pos--;
    } else {
      while (pos < len && ((escaped && escaped[pos]) || !strchr(ifs, text[pos]))) pos++;
    }
    sb_var_set(sh, argv[i], sb_strndup(text+start, pos-start), -1);
    while (pos < len && (!escaped || !escaped[pos]) && strchr(ifs,text[pos]) && strchr(" \t",text[pos])) pos++;
    if (pos < len && (!escaped || !escaped[pos]) && strchr(ifs,text[pos])) pos++;
  }
  return status;
}

static int bi_source(Shell *sh, char **argv, int argc, IO *io) {
  if (argc < 2) {
    io_ewrites(io, "source: filename argument required\n");
    return 2;
  }
  wchar_t wpath[MAX_PATH * 4];
  if (!sb_expand_path(argv[1], wpath, MAX_PATH * 4)) return 1;
  HANDLE h = CreateFileW(wpath, GENERIC_READ, FILE_SHARE_READ | FILE_SHARE_WRITE, NULL,
                         OPEN_EXISTING, FILE_ATTRIBUTE_NORMAL, NULL);
  if (h == INVALID_HANDLE_VALUE) {
    io_eprintf(io, "source: %s: no such file\n", argv[1]);
    return 1;
  }
  Sbuf b;
  sbuf_init(&b);
  char buf[65536];
  for (;;) {
    DWORD got = 0;
    if (!ReadFile(h, buf, sizeof(buf), &got, NULL) || got == 0) break;
    sbuf_add(&b, buf, got);
  }
  CloseHandle(h);
  char **saved_pos = sh->pos;
  int saved_n = sh->npos;
  if (argc > 2) { sh->pos = argv + 2; sh->npos = argc - 2; }
  int saved_hr = sh->has_return, saved_fr = sh->func_return;
  sh->has_return = 0;
  int st = sb_exec_text(sh, b.p == NULL ? "" : b.p, b.len, io);
  /* sourced 文件里的 return 只结束该文件，状态取 return 的值。 */
  if (sh->has_return) st = sh->func_return;
  sh->has_return = saved_hr;
  sh->func_return = saved_fr;
  free(b.p);
  sh->pos = saved_pos;
  sh->npos = saved_n;
  if (st < 0) return 2;
  return st;
}

static int bi_eval(Shell *sh, char **argv, int argc, IO *io) {
  Sbuf b;
  sbuf_init(&b);
  for (int i = 1; i < argc; i++) {
    if (i > 1) sbuf_addc(&b, ' ');
    sbuf_adds(&b, argv[i]);
  }
  int st = sb_exec_text(sh, b.p == NULL ? "" : b.p, b.len, io);
  free(b.p);
  if (st < 0) return 2;
  return st;
}

static int bi_command(Shell *sh, char **argv, int argc, IO *io) {
  int i = 1;
  int verbose = 0;
  if (i < argc && (strcmp(argv[i], "-v") == 0 || strcmp(argv[i], "-V") == 0)) {
    verbose = argv[i][1] == 'V';
    i++;
    if (i >= argc) return 0;
    const char *name = argv[i];
    if (sb_builtin_p(sh, name)) { io_printf(io, "%s\n", name); return 0; }
    char *r = sb_resolve_command(sh, name);
    if (r == NULL) return 1;
    io_printf(io, "%s\n", verbose ? sb_strfmt("%s is %s", name, r) : r);
    return 0;
  }
  if (i >= argc) return 0;
  if (sb_builtin_p(sh, argv[i]) && strcmp(argv[i], "command") != 0) {
    return sb_builtin_run(sh, argv[i], argv + i, argc - i, io);
  }
  char *r = sb_resolve_command(sh, argv[i]);
  if (r == NULL) {
    io_eprintf(io, "command: %s: command not found\n", argv[i]);
    return 127;
  }
  DWORD pid = 0;
  if (sb_spawn(sh, argv + i, argc - i, io, NULL, &pid) != 0) return 127;
  int st = 127;
  if (sb_wait(sh, pid, &st) != 0) return 124;
  return st;
}

static int bi_type(Shell *sh, char **argv, int argc, IO *io) {
  int rc = 0;
  for (int i = 1; i < argc; i++) {
    const char *name = argv[i];
    if (sb_builtin_p(sh, name)) io_printf(io, "%s is a shell builtin\n", name);
    else {
      char *r = sb_resolve_command(sh, name);
      if (r != NULL) io_printf(io, "%s is %s\n", name, r);
      else { io_printf(io, "%s: not found\n", name); rc = 1; }
    }
  }
  return rc;
}

static int bi_local(Shell *sh, char **argv, int argc, IO *io) {
  (void)io;
  for (int i = 1; i < argc; i++) {
    char *eq = strchr(argv[i], '=');
    if (eq != NULL) {
      char *name = sb_strndup(argv[i], (size_t)(eq - argv[i]));
      local_save(sh, name);
      sb_var_set(sh, name, eq + 1, -1);
    } else {
      local_save(sh, argv[i]);
    }
  }
  return 0;
}

static int bi_declare(Shell *sh, char **argv, int argc, IO *io) {
  int export = 0;
  int print = 0;
  int i = 1;
  while (i < argc && argv[i][0] == '-') {
    for (const char *p = argv[i] + 1; *p != 0; p++) {
      if (*p == 'x') export = 1;
      else if (*p == 'p') print = 1;
      else if (*p == 'f') { for (int k = 0; k < sh->nfuncs; k++) io_printf(io, "%s\n", sh->funcs[k].name); return 0; }
    }
    i++;
  }
  if (print || i >= argc) {
    for (int k = 0; k < sh->nvars; k++) io_printf(io, "declare -%s %s=%s\n",
      sh->vars[k].exported ? "x" : "-", sh->vars[k].name, sh->vars[k].value);
    return 0;
  }
  for (; i < argc; i++) {
    char *eq = strchr(argv[i], '=');
    if (eq != NULL) {
      char *name = sb_strndup(argv[i], (size_t)(eq - argv[i]));
      sb_var_set(sh, name, eq + 1, export ? 1 : -1);
    } else {
      if (sb_var_get(sh, argv[i]) == NULL) sb_var_set(sh, argv[i], "", export);
      else if (export) sb_var_export(sh, argv[i], 1);
    }
  }
  return 0;
}

static int bi_readonly(Shell *sh, char **argv, int argc, IO *io) {
  (void)io;
  for (int i = 1; i < argc; i++) {
    char *eq = strchr(argv[i], '=');
    if (eq != NULL) {
      char *name = sb_strndup(argv[i], (size_t)(eq - argv[i]));
      sb_var_set(sh, name, eq + 1, -1);
    }
  }
  return 0;
}

static int bi_trap(Shell *sh, char **argv, int argc, IO *io) {
  (void)io;
  if (argc < 2) return 0;
  /* 只实现 EXIT(0) 的最低语义：退出前执行一次。 */
  for (int i = 2; i < argc; i++) {
    if (strcmp(argv[i], "EXIT") == 0 || strcmp(argv[i], "0") == 0) {
      if (strcmp(argv[1], "-") == 0 || argv[1][0] == 0) sh->trap_exit = NULL;
      else sh->trap_exit = sb_strdup(argv[1]);
      return 0;
    }
  }
  return 0;
}

static int bi_alias(Shell *sh, char **argv, int argc, IO *io) {
  if (argc < 2) return 0;
  for (int i = 1; i < argc; i++) {
    char *eq = strchr(argv[i], '=');
    if (eq != NULL) {
      char *name = sb_strfmt("__SB_ALIAS_%s", sb_strndup(argv[i], (size_t)(eq - argv[i])));
      sb_var_set(sh, name, eq + 1, 0);
    }
  }
  (void)io;
  return 0;
}

static int bi_umask(Shell *sh, char **argv, int argc, IO *io) {
  (void)sh;
  if (argc < 2) { io_writes(io, "0022\n"); return 0; }
  return 0;
}

static int bi_exec(Shell *sh, char **argv, int argc, IO *io) {
  if (argc < 2) return 0;
  DWORD pid = 0;
  if (sb_spawn(sh, argv + 1, argc - 1, io, NULL, &pid) != 0) return 127;
  int st = 127;
  if (sb_wait(sh, pid, &st) != 0) st = 124;
  sh->exit_requested = 1;
  sh->exit_code = st;
  return st;
}

static int bi_let(Shell *sh, char **argv, int argc, IO *io) {
  (void)io;
  long long last = 0;
  for (int i = 1; i < argc; i++) {
    char *v = sb_eval_arith_text(sh, argv[i]);
    if (v == NULL) return 1;
    last = strtoll(v, NULL, 10);
  }
  return last != 0 ? 0 : 1;
}

static int bi_test(Shell *sh, char **argv, int argc, IO *io);

static int bi_hash(Shell *sh, char **argv, int argc, IO *io) {
  (void)sh; (void)argv; (void)argc; (void)io;
  return 0;
}

static int bi_jobs(Shell *sh, char **argv, int argc, IO *io) {
  (void)sh; (void)argv; (void)argc; (void)io;
  return 0;
}

/* --------------------------------------------------------------- test/[ */

typedef struct { Shell *sh; char **argv; int argc; int i; } TestP;

static int test_primary(TestP *t);

static int test_or(TestP *t);

static int test_and(TestP *t) {
  int v = test_primary(t);
  while (t->i < t->argc && strcmp(t->argv[t->i], "-a") == 0) {
    t->i++;
    int r = test_primary(t);
    v = v && r;
  }
  return v;
}

static int test_or(TestP *t) {
  int v = test_and(t);
  while (t->i < t->argc && strcmp(t->argv[t->i], "-o") == 0) {
    t->i++;
    int r = test_and(t);
    v = v || r;
  }
  return v;
}

static long test_num(const char *s) { return strtol(s, NULL, 10); }

static int test_primary(TestP *t) {
  if (t->i >= t->argc) return 0;
  const char *a = t->argv[t->i];
  if (strcmp(a, "!") == 0) { t->i++; return !test_primary(t); }
  if (strcmp(a, "(") == 0) {
    t->i++;
    int v = test_or(t);
    if (t->i < t->argc && strcmp(t->argv[t->i], ")") == 0) t->i++;
    return v;
  }
  if ((strcmp(a, "-e") == 0 || strcmp(a, "-f") == 0 || strcmp(a, "-d") == 0 ||
       strcmp(a, "-r") == 0 || strcmp(a, "-w") == 0 || strcmp(a, "-x") == 0 ||
       strcmp(a, "-s") == 0 || strcmp(a, "-L") == 0 || strcmp(a, "-h") == 0) && t->i + 1 < t->argc) {
    const char *path = t->argv[t->i + 1];
    t->i += 2;
    wchar_t wpath[MAX_PATH * 4];
    if (!sb_expand_path(path, wpath, MAX_PATH * 4)) return 0;
    DWORD attrs = GetFileAttributesW(wpath);
    if (attrs == INVALID_FILE_ATTRIBUTES) return 0;
    if (strcmp(a, "-e") == 0) return 1;
    if (strcmp(a, "-f") == 0) return (attrs & FILE_ATTRIBUTE_DIRECTORY) == 0;
    if (strcmp(a, "-d") == 0) return (attrs & FILE_ATTRIBUTE_DIRECTORY) != 0;
    if (strcmp(a, "-r") == 0) return 1;
    if (strcmp(a, "-w") == 0) return (attrs & FILE_ATTRIBUTE_READONLY) == 0;
    if (strcmp(a, "-s") == 0) return GetFileAttributesW(wpath) != INVALID_FILE_ATTRIBUTES && sb_file_exists(path);
    if (strcmp(a, "-L") == 0 || strcmp(a, "-h") == 0) return (attrs & FILE_ATTRIBUTE_REPARSE_POINT) != 0;
    return 0;
  }
  if ((strcmp(a, "-z") == 0 || strcmp(a, "-n") == 0) && t->i + 1 < t->argc) {
    int empty = t->argv[t->i + 1][0] == 0;
    t->i += 2;
    return strcmp(a, "-z") == 0 ? empty : !empty;
  }
  if (t->i + 2 < t->argc) {
    const char *op = t->argv[t->i + 1];
    const char *b = t->argv[t->i + 2];
    if (strcmp(op, "=") == 0 || strcmp(op, "==") == 0) { t->i += 3; return strcmp(a, b) == 0; }
    if (strcmp(op, "!=") == 0) { t->i += 3; return strcmp(a, b) != 0; }
    if (strcmp(op, "<") == 0) { t->i += 3; return strcmp(a, b) < 0; }
    if (strcmp(op, ">") == 0) { t->i += 3; return strcmp(a, b) > 0; }
    if (strcmp(op, "-eq") == 0) { t->i += 3; return test_num(a) == test_num(b); }
    if (strcmp(op, "-ne") == 0) { t->i += 3; return test_num(a) != test_num(b); }
    if (strcmp(op, "-lt") == 0) { t->i += 3; return test_num(a) < test_num(b); }
    if (strcmp(op, "-le") == 0) { t->i += 3; return test_num(a) <= test_num(b); }
    if (strcmp(op, "-gt") == 0) { t->i += 3; return test_num(a) > test_num(b); }
    if (strcmp(op, "-ge") == 0) { t->i += 3; return test_num(a) >= test_num(b); }
  }
  t->i++;
  return a[0] != 0;
}

static int bi_test(Shell *sh, char **argv, int argc, IO *io) {
  (void)io;
  int n = argc;
  if (argv[0][0] == '[') {
    if (n > 0 && strcmp(argv[n - 1], "]") != 0) {
      io_ewrites(io, "[: missing ']'\n");
      return 2;
    }
    n--;
  }
  TestP t;
  t.sh = sh;
  t.argv = argv;
  t.argc = n;
  t.i = 1;
  if (n <= 1) return 1;
  return test_or(&t) ? 0 : 1;
}

/* ------------------------------------------------------------ dispatch */

typedef struct { const char *name; int (*fn)(Shell *, char **, int, IO *); } Builtin;

static const Builtin BUILTINS[] = {
  { ":", bi_true },
  { "true", bi_true },
  { "false", bi_false },
  { "echo", bi_echo },
  { "printf", bi_printf },
  { "pwd", bi_pwd },
  { "cd", bi_cd },
  { "export", bi_export },
  { "unset", bi_unset },
  { "set", bi_set },
  { "shift", bi_shift },
  { "exit", bi_exit },
  { "return", bi_return },
  { "break", bi_break },
  { "continue", bi_continue },
  { "read", bi_read },
  { "source", bi_source },
  { ".", bi_source },
  { "eval", bi_eval },
  { "command", bi_command },
  { "type", bi_type },
  { "local", bi_local },
  { "declare", bi_declare },
  { "typeset", bi_declare },
  { "readonly", bi_readonly },
  { "trap", bi_trap },
  { "alias", bi_alias },
  { "unalias", bi_trap },
  { "umask", bi_umask },
  { "exec", bi_exec },
  { "let", bi_let },
  { "test", bi_test },
  { "[", bi_test },
  { "hash", bi_hash },
  { "jobs", bi_jobs },
  { "wait", bi_wait },
  { "shopt", bi_true },
  { "getopts", bi_false },
  { "history", bi_true },
};

int sb_builtin_p(Shell *sh, const char *name) {
  (void)sh;
  for (size_t i = 0; i < sizeof(BUILTINS) / sizeof(BUILTINS[0]); i++) {
    if (strcmp(BUILTINS[i].name, name) == 0) return 1;
  }
  return sb_util_p(name);
}

int sb_builtin_run(Shell *sh, const char *name, char **argv, int argc, IO *io) {
  for (size_t i = 0; i < sizeof(BUILTINS) / sizeof(BUILTINS[0]); i++) {
    if (strcmp(BUILTINS[i].name, name) == 0) return BUILTINS[i].fn(sh, argv, argc, io);
  }
  return sb_util_run(sh, name, argv, argc, io);
}

#include "sb.h"
#include <string.h>
#include <stdio.h>
#include <stdlib.h>

int sb_expand_ambiguous;

static IO sh_base_io(Shell *sh, IO *io);

/* --------------------------------------------------------------- variables */

static Var *find_var(Shell *sh, const char *name) {
  for (int i = 0; i < sh->nvars; i++) {
    if (strcmp(sh->vars[i].name, name) == 0) return &sh->vars[i];
  }
  return NULL;
}

/* ------------------------------------------------------------------ arrays */

static SbArray *find_array(Shell *sh, const char *name) {
  for (int i = 0; i < sh->narrays; i++) {
    if (strcmp(sh->arrays[i].name, name) == 0) return &sh->arrays[i];
  }
  return NULL;
}

static SbArray *get_array(Shell *sh, const char *name, int create) {
  SbArray *a = find_array(sh, name);
  if (a != NULL || !create) return a;
  if (sh->narrays + 1 >= sh->acap) {
    sh->acap = sh->acap == 0 ? 4 : sh->acap * 2;
    SbArray *next = (SbArray *)sb_alloc(sizeof(SbArray) * (size_t)sh->acap);
    if (sh->narrays > 0) memcpy(next, sh->arrays, sizeof(SbArray) * (size_t)sh->narrays);
    sh->arrays = next;
  }
  a = &sh->arrays[sh->narrays++];
  a->name = sb_strdup(name);
  a->n = 0;
  a->cap = 0;
  a->vals = NULL;
  return a;
}

void sb_array_set(Shell *sh, const char *name, int idx, const char *value) {
  if (idx < 0 || idx >= 1048576) {
    io_ewrites(&SB_IO_STD, "streambash: array index out of range\n");
    sh->exit_requested = 1;
    sh->exit_code = 1;
    return;
  }
  Var *scalar = find_var(sh,name);
  const char *old = scalar ? scalar->value : NULL;
  if (scalar) sb_var_unset(sh,name);
  SbArray *a = get_array(sh, name, 1);
  if (old && idx > 0) sb_array_set(sh,name,0,old);
  if (idx >= a->cap) {
    int cap = a->cap == 0 ? 4 : a->cap;
    while (cap <= idx) cap *= 2;
    char **next = (char **)sb_alloc(sizeof(char *) * (size_t)cap);
    if (a->n > 0) memcpy(next, a->vals, sizeof(char *) * (size_t)a->n);
    a->vals = next;
    a->cap = cap;
  }
  for (int k = a->n; k < idx; k++) a->vals[k] = NULL;
  a->vals[idx] = sb_strdup(value != NULL ? value : "");
  if (idx + 1 > a->n) a->n = idx + 1;
}

char *sb_array_get(Shell *sh, const char *name, int idx) {
  SbArray *a = find_array(sh, name);
  if (a != NULL && a->n) {
    if (idx < 0) idx += a->n;
    if (idx < 0 || idx >= a->n) return NULL;
    return a->vals[idx];
  }
  if (idx == 0) {
    const char *v = sb_var_get(sh, name);
    return (char *)v;
  }
  return NULL;
}

int sb_array_len(Shell *sh, const char *name) {
  SbArray *a = find_array(sh, name);
  if (a != NULL && a->n) return a->n;
  return sb_var_get(sh, name) != NULL ? 1 : 0;
}

void sb_array_clear(Shell *sh, const char *name) {
  SbArray *a = find_array(sh, name);
  if (a != NULL) { a->n = 0; return; }
}

const char *sb_var_get(Shell *sh, const char *name) {
  if (sh == NULL) return NULL;
  Var *v = find_var(sh, name);
  if (v != NULL) return v->value;
  SbArray *a = find_array(sh, name);
  if (a != NULL && a->n > 0) return a->vals[0];
  return NULL;
}

void sb_var_set(Shell *sh, const char *name, const char *value, int exported) {
  if (!strcmp(name,"OPTIND")) sh->option_offset=0;
  Var *v = find_var(sh, name);
  if (v != NULL) {
    v->value = sb_strdup(value);
    if (exported >= 0) v->exported = exported;
    return;
  }
  if (sh->nvars + 1 >= sh->vcap) {
    int cap = sh->vcap == 0 ? 32 : sh->vcap * 2;
    Var *next = (Var *)sb_alloc(sizeof(Var) * (size_t)cap);
    if (sh->nvars > 0) memcpy(next, sh->vars, sizeof(Var) * (size_t)sh->nvars);
    sh->vars = next;
    sh->vcap = cap;
  }
  sh->vars[sh->nvars].name = sb_strdup(name);
  sh->vars[sh->nvars].value = sb_strdup(value);
  sh->vars[sh->nvars].exported = exported > 0;
  sh->nvars++;
}

void sb_var_unset(Shell *sh, const char *name) {
  for (int i = 0; i < sh->narrays; i++) {
    if (strcmp(sh->arrays[i].name, name) == 0) {
      sh->arrays[i].n = 0;
      break;
    }
  }
  for (int i = 0; i < sh->nvars; i++) {
    if (strcmp(sh->vars[i].name, name) == 0) {
      memmove(&sh->vars[i], &sh->vars[i + 1], sizeof(Var) * (size_t)(sh->nvars - i - 1));
      sh->nvars--;
      return;
    }
  }
}

void sb_var_export(Shell *sh, const char *name, int on) {
  Var *v = find_var(sh, name);
  if (v != NULL) v->exported = on;
}

void sb_set_arg0(Shell *sh, const char *name) { sh->arg0 = sb_strdup(name); }

void sb_set_pos(Shell *sh, char **argv, int argc) {
  sh->pos = argv;
  sh->npos = argc;
}

int sb_var_is_name(const char *s, size_t n) {
  if (n == 0) return 0;
  char c = s[0];
  if (!((c >= 'A' && c <= 'Z') || (c >= 'a' && c <= 'z') || c == '_')) return 0;
  for (size_t i = 1; i < n; i++) {
    c = s[i];
    if (!((c >= 'A' && c <= 'Z') || (c >= 'a' && c <= 'z') || (c >= '0' && c <= '9') || c == '_')) return 0;
  }
  return 1;
}

void sb_import_env(Shell *sh, wchar_t **envp, int count) {
  for (int i = 0; i < count; i++) {
    wchar_t *e = envp[i];
    if (e == NULL || e[0] == L'=') continue;
    wchar_t *eq = wcschr(e, L'=');
    if (eq == NULL) continue;
    size_t nlen = (size_t)(eq - e);
    char *name = (char *)sb_alloc(nlen * 4 + 1);
    name[nlen * 4] = 0;
    /* WideCharToMultiByte does not NUL-terminate for explicit lengths. */
    int got = WideCharToMultiByte(CP_UTF8, 0, e, (int)nlen, name, (int)(nlen * 4), NULL, NULL);
    if (got > 0) name[got] = 0;
    char *value = sb_utf8(eq + 1);
    if (value == NULL) value = "";
    /* A Windows environment may use Path. A second PATH entry would be
     * invisible to an external child looking up the first spelling. */
    if (sb_ci_eq(name,"PATH")) name="PATH";
    if (sb_ci_eq(name,"PATHEXT")) name="PATHEXT";
    sb_var_set(sh, name, value, 1);
  }
}

static int path_has_posix_seps(const char *p) {
  while (*p) {
    const char *end=sb_path_entry_end(p);
    if (*end==':' || (*p=='/' && p[1] && p[2]=='/')) return 1;
    if (!*end) break;
    p=end+1;
  }
  return 0;
}

static char *winize_one(const char *in) {
  if (in[0] == '/' && in[1] != 0 && in[2] == '/' &&
      ((in[1] >= 'a' && in[1] <= 'z') || (in[1] >= 'A' && in[1] <= 'Z'))) {
    size_t n = strlen(in);
    char *r = (char *)sb_alloc(n + 4);
    r[0] = (char)(in[1] >= 'a' ? in[1] - 32 : in[1]);
    r[1] = ':';
    size_t j = 2;
    for (size_t i = 2; i < n; i++) r[j++] = in[i] == '/' ? '\\' : in[i];
    r[j] = 0;
    return r;
  }
  char *r = sb_strdup(in);
  for (char *s = r; *s != 0; s++) if (*s == '/') *s = '\\';
  return r;
}

void sb_export_env(Shell *sh, Sbuf *out) {
  for (int i = 0; i < sh->nvars; i++) {
    Var *v = &sh->vars[i];
    if (!v->exported) continue;
    if (strcmp(v->name, "PATH") == 0 && path_has_posix_seps(v->value)) {
      /* POSIX ':' list -> Windows ';' list */
      Sbuf b;
      sbuf_init(&b);
      const char *p = v->value;
      while (*p) {
        const char *end=sb_path_entry_end(p);
        if (end>p) sbuf_adds(&b,winize_one(sb_strndup(p,(size_t)(end-p))));
        if (!*end) break;
        sbuf_addc(&b,';');
        p=end+1;
      }
      sbuf_addf(out, "%s=%s", v->name, b.p == NULL ? "" : b.p);
      sbuf_addc(out, '\0');
      free(b.p);
      continue;
    }
    sbuf_addf(out, "%s=%s", v->name, v->value);
    sbuf_addc(out, '\0');
  }
  sbuf_addc(out, '\0');
}

/* ------------------------------------------------------------------- meta */

/* Record lengths count UTF-8 bytes. Field separators inside values are data. */
static void meta_put(Sbuf *b, const char *s) {
  sbuf_addf(b, "%zu:", strlen(s));
  sbuf_adds(b, s);
}

static char *meta_get(const char **p, const char *end) {
  if (*p >= end || **p < '0' || **p > '9') return NULL;
  char *after;
  unsigned long n = strtoul(*p, &after, 10);
  if (after >= end || *after++ != ':' || n > (size_t)(end - after)) return NULL;
  *p = after + n;
  return sb_strndup(after, n);
}

static void meta_begin(Shell *sh, Sbuf *vars, Sbuf *funcs, Sbuf *pos) {
  sbuf_init(vars);
  sbuf_init(funcs);
  sbuf_init(pos);
  for (int i = 0; i < sh->nvars; i++) {
    Var *v = &sh->vars[i];
    if (strncmp(v->name, "__SB_", 5) == 0) continue;
    sbuf_addc(vars, v->exported ? '1' : '0');
    meta_put(vars, v->name);
    meta_put(vars, v->value);
  }
  for (int i = 0; i < sh->narrays; i++) {
    SbArray *a = &sh->arrays[i];
    for (int k = 0; k < a->n; k++) if (a->vals[k]) {
      sbuf_addc(vars, 'A');
      meta_put(vars, a->name);
      meta_put(vars, sb_strfmt("%d", k));
      meta_put(vars, a->vals[k]);
    }
  }
  for (int i = 0; i < sh->nfuncs; i++) {
    if (sh->funcs[i].def_src != NULL) {
      sbuf_adds(funcs, sh->funcs[i].def_src);
      sbuf_addc(funcs, '\n');
    }
  }
  for (int i = 0; i < sh->npos; i++) meta_put(pos, sh->pos[i]);
}

static void inject_meta(Shell *sh, Sbuf *vars, Sbuf *funcs, Sbuf *pos) {
  sb_var_set(sh, "__SB_VARS", vars->p ? vars->p : "", 1);
  sb_var_set(sh, "__SB_FUNCS", funcs->p ? funcs->p : "", 1);
  sb_var_set(sh, "__SB_POS", pos->p ? pos->p : "", 1);
  sb_var_set(sh, "__SB_ARG0", sh->arg0 ? sh->arg0 : "streambash", 1);
  sb_var_set(sh, "__SB_STATE", sb_strfmt("%d %d %d %d %u %zu", sh->last_status, sh->opt_u,
             sh->opt_pipefail, sh->opt_e && !sh->no_errexit, sh->flags, sh->option_offset), 1);
}

static void drop_meta(Shell *sh) {
  sb_var_unset(sh, "__SB_VARS");
  sb_var_unset(sh, "__SB_FUNCS");
  sb_var_unset(sh, "__SB_POS");
  sb_var_unset(sh, "__SB_ARG0");
  sb_var_unset(sh, "__SB_STATE");
  sb_var_unset(sh, "__SB_DEPTH");
}

void sb_sub_init(Shell *sh) {
  const char *p = sb_getenv("__SB_VARS");
  if (p) {
    const char *end = p + strlen(p);
    while (p < end) {
      char kind = *p++;
      char *name = meta_get(&p, end);
      char *v = meta_get(&p, end);
      if (!name || !v) break;
      if (kind == 'A') {
        char *value = meta_get(&p, end);
        if (!value) break;
        sb_array_set(sh, name, (int)strtol(v,NULL,10), value);
      } else sb_var_set(sh, name, v, kind == '1');
    }
  }
  p = sb_getenv("__SB_POS");
  if (p && *p) {
    const char *end = p + strlen(p);
    int cap = 8, n = 0;
    char **args = sb_alloc(sizeof(char *) * cap);
    while (p < end) {
      char *v = meta_get(&p, end);
      if (!v) break;
      if (n == cap) {
        cap *= 2;
        char **next = sb_alloc(sizeof(char *) * cap);
        memcpy(next, args, n * sizeof(char *));
        args = next;
      }
      args[n++] = v;
    }
    sb_set_pos(sh, args, n);
  }
  const char *arg0 = sb_getenv("__SB_ARG0");
  if (arg0) sh->arg0 = sb_strdup(arg0);
  const char *state = sb_getenv("__SB_STATE");
  if (state) {
    char *end;
    sh->last_status = (int)strtol(state, &end, 10);
    sh->opt_u = strtol(end, &end, 10) != 0;
    sh->opt_pipefail = strtol(end, &end, 10) != 0;
    sh->opt_e = strtol(end, &end, 10) != 0;
    sh->flags = (unsigned)strtoul(end,&end,10);
    sh->option_offset = strtoul(end,NULL,10);
  }
  drop_meta(sh);
}
/* ----------------------------------------------------------------- funcs */

static Func *find_func(Shell *sh, const char *name) {
  for (int i = 0; i < sh->nfuncs; i++) {
    if (strcmp(sh->funcs[i].name, name) == 0) return &sh->funcs[i];
  }
  return NULL;
}

static void register_func(Shell *sh, const char *name, Node *body, Redir *redirs,
                          const char *def_src, size_t def_len) {
  Func *f = find_func(sh, name);
  if (f == NULL) {
    if (sh->nfuncs + 1 >= sh->fcap) {
      int cap = sh->fcap == 0 ? 8 : sh->fcap * 2;
      Func *next = (Func *)sb_alloc(sizeof(Func) * (size_t)cap);
      if (sh->nfuncs > 0) memcpy(next, sh->funcs, sizeof(Func) * (size_t)sh->nfuncs);
      sh->funcs = next;
      sh->fcap = cap;
    }
    f = &sh->funcs[sh->nfuncs++];
    f->name = sb_strdup(name);
  }
  f->body = body;
  f->redirs = redirs;
  f->def_src = def_src != NULL ? sb_strndup(def_src, def_len) : NULL;
}

/* ------------------------------------------------------------ redirections */

typedef struct {
  IO io;
  DWORD consumers[32];
  int nconsumers;
  Shell *shell;
  HANDLE owned[32];
  int nowned;
  HANDLE fd[16];
  int fdset[16];
} RedirState;

static void rs_close(RedirState *rs) {
  for (int i = 0; i < rs->nowned; i++) CloseHandle(rs->owned[i]);
  rs->nowned = 0;
  while (rs->nconsumers) {
    int status;
    sb_wait(rs->shell, rs->consumers[--rs->nconsumers], &status);
  }
}

/* A lexical redirection shadows the corresponding persistent descriptor
 * only for the command body. Its handles remain owned by RedirState. */
typedef struct { HANDLE h[16]; int set[16], owned[16]; } FdScope;

static void scope_enter(Shell *sh, RedirState *rs, FdScope *old) {
  for (int i = 0; i < 16; ++i) if (rs->fdset[i]) {
    old->h[i] = sh->pfd[i];
    old->set[i] = sh->pfd_set[i];
    old->owned[i] = sh->pfd_owned[i];
    sh->pfd[i] = rs->fd[i];
    sh->pfd_set[i] = 1;
    sh->pfd_owned[i] = 0;
  }
}

static void scope_leave(Shell *sh, RedirState *rs, FdScope *old) {
  for (int i = 0; i < 16; ++i) if (rs->fdset[i]) {
    if (sh->pfd_owned[i]) CloseHandle(sh->pfd[i]);
    sh->pfd[i] = old->h[i];
    sh->pfd_set[i] = old->set[i];
    sh->pfd_owned[i] = old->owned[i];
  }
}

static HANDLE clone_fd(HANDLE h) {
  HANDLE copy;
  HANDLE self = GetCurrentProcess();
  return h && h != INVALID_HANDLE_VALUE && DuplicateHandle(self,h,self,&copy,0,FALSE,DUPLICATE_SAME_ACCESS)
    ? copy : INVALID_HANDLE_VALUE;
}

static void rs_own(RedirState *rs, HANDLE h) {
  if (h != NULL && h != INVALID_HANDLE_VALUE && rs->nowned < 32) rs->owned[rs->nowned++] = h;
}

static HANDLE open_read(const char *posix, IO *io) {
  if (strcmp(posix, "/dev/null") == 0) {
    return CreateFileW(L"NUL", GENERIC_READ, FILE_SHARE_READ | FILE_SHARE_WRITE, NULL, OPEN_EXISTING, 0, NULL);
  }
  if (strcmp(posix, "/dev/stdin") == 0) return clone_fd(io->in ? io->in : GetStdHandle(STD_INPUT_HANDLE));
  if (strcmp(posix, "/dev/stderr") == 0) return clone_fd(io->err ? io->err : GetStdHandle(STD_ERROR_HANDLE));
  if (strcmp(posix, "/dev/stdout") == 0) return clone_fd(io->out ? io->out : GetStdHandle(STD_OUTPUT_HANDLE));
  wchar_t wpath[MAX_PATH * 4];
  if (!sb_expand_path(posix, wpath, MAX_PATH * 4)) return INVALID_HANDLE_VALUE;
  SECURITY_ATTRIBUTES sa = { sizeof(sa), NULL, TRUE };
  return CreateFileW(wpath, GENERIC_READ, FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE,
                     &sa, OPEN_EXISTING, FILE_ATTRIBUTE_NORMAL, NULL);
}

static HANDLE open_write(const char *posix, int append, int exclusive) {
  wchar_t wpath[MAX_PATH * 4];
  if (strcmp(posix, "/dev/null") == 0) {
    wcscpy(wpath, L"NUL");
  } else if (strcmp(posix, "/dev/stdout") == 0) {
    return clone_fd(GetStdHandle(STD_OUTPUT_HANDLE));
  } else if (strcmp(posix, "/dev/stderr") == 0) {
    return clone_fd(GetStdHandle(STD_ERROR_HANDLE));
  } else if (!sb_expand_path(posix, wpath, MAX_PATH * 4)) {
    return INVALID_HANDLE_VALUE;
  }
  SECURITY_ATTRIBUTES sa = { sizeof(sa), NULL, TRUE };
  HANDLE h = CreateFileW(wpath, GENERIC_WRITE, FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE,
                         &sa, append ? OPEN_ALWAYS : exclusive && strcmp(posix,"/dev/null") ?
                         CREATE_NEW : CREATE_ALWAYS, FILE_ATTRIBUTE_NORMAL, NULL);
  if (h != INVALID_HANDLE_VALUE && append) SetFilePointer(h, 0, NULL, FILE_END);
  return h;
}

static HANDLE open_rdwr(const char *posix) {
  wchar_t wpath[MAX_PATH * 4];
  if (!sb_expand_path(posix, wpath, MAX_PATH * 4)) return INVALID_HANDLE_VALUE;
  SECURITY_ATTRIBUTES sa = { sizeof(sa), NULL, TRUE };
  return CreateFileW(wpath, GENERIC_READ | GENERIC_WRITE,
                     FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE,
                     &sa, OPEN_ALWAYS, FILE_ATTRIBUTE_NORMAL, NULL);
}

static HANDLE temp_with_data(Shell *sh, const char *data, size_t len) {
  wchar_t tmp[MAX_PATH * 4];
  DWORD n = GetTempPathW(MAX_PATH * 4, tmp);
  if (!n || n>=MAX_PATH*4) return INVALID_HANDLE_VALUE;
  static unsigned long counter;
  SECURITY_ATTRIBUTES sa = { sizeof(sa), NULL, TRUE };
  HANDLE h=INVALID_HANDLE_VALUE;
  for (int attempt=0;attempt<8;attempt++) {
    wchar_t *name=sb_wappend(tmp,sb_wide(sb_strfmt("streambash-%lu-%lu-%lu.tmp",
                             GetCurrentProcessId(),GetTickCount(),counter++)));
    h=CreateFileW(name, GENERIC_READ|GENERIC_WRITE, FILE_SHARE_READ|FILE_SHARE_WRITE|FILE_SHARE_DELETE,
                  &sa,CREATE_NEW,FILE_ATTRIBUTE_TEMPORARY|FILE_FLAG_DELETE_ON_CLOSE,NULL);
    if (h!=INVALID_HANDLE_VALUE || GetLastError()!=ERROR_FILE_EXISTS) break;
  }
  if (h==INVALID_HANDLE_VALUE) return h;
  DWORD wrote=0;
  LARGE_INTEGER zero={0};
  if (len>MAXDWORD || !WriteFile(h,data,(DWORD)len,&wrote,NULL) || wrote!=len ||
      !SetFilePointerEx(h,zero,NULL,FILE_BEGIN)) {
    CloseHandle(h);
    return INVALID_HANDLE_VALUE;
  }
  (void)sh;
  return h;
}

static int redir_collect(Redir *r, Redir **arr, int cap) {
  int n = 0;
  while (r != NULL && n < cap) { arr[n++] = r; r = r->next; }
  /* list is reversed; restore source order */
  for (int i = 0; i < n / 2; i++) {
    Redir *t = arr[i];
    arr[i] = arr[n - 1 - i];
    arr[n - 1 - i] = t;
  }
  return n;
}

static int spawn_subshell(Shell *, const char *, size_t, IO *, DWORD *);

static int apply_redirs(Shell *sh, Redir *list, IO *base, RedirState *rs) {
  memset(rs, 0, sizeof(*rs));
  sb_expand_ambiguous = 0; /* 每次重定向独立判断，旧实现是全局粘滞 */
  rs->shell = sh;
  rs->io = *base;
  HANDLE fd[16];
  memset(fd, 0, sizeof(fd));
  fd[0] = base->in != NULL ? base->in : GetStdHandle(STD_INPUT_HANDLE);
  fd[1] = base->out != NULL ? base->out : GetStdHandle(STD_OUTPUT_HANDLE);
  fd[2] = base->err != NULL ? base->err : GetStdHandle(STD_ERROR_HANDLE);
  for (int i = 3; i < 16; i++) {
    if (sh->pfd_set[i]) fd[i] = sh->pfd[i];
  }
  Redir *arr[32];
  int n = redir_collect(list, arr, 32);
  if (n == 32 && arr[0]->next) {
    io_ewrites(base, "streambash: too many redirections\n");
    return 0;
  }
  for (int i = 0; i < n; i++) {
    Redir *r = arr[i];
    char *path = NULL;
    Redir expanded;
    if (r->kind == R_DUP_OUT || r->kind == R_DUP_IN) {
      int src = r->dup_fd;
      if (src == -2) {
        path = sb_expand_plain(sh, r->target);
        if (!path || !*path || sb_expand_ambiguous) goto bad_fd;
        if (strcmp(path, "-") == 0) src = -1;
        else if (strspn(path, "0123456789") == strlen(path)) src = strtol(path, NULL, 10);
        else if (r->kind == R_DUP_OUT && r->fd == 1) {
          expanded = *r;
          expanded.kind = R_BOTH;
          r = &expanded;
        } else goto bad_fd;
      }
      if (src != -2) {
        if (src > 15 || (src >= 0 && (!fd[src] || fd[src] == INVALID_HANDLE_VALUE))) {
bad_fd:
          io_eprintf(base, "streambash: bad file descriptor\n");
          rs_close(rs);
          return 0;
        }
        rs->fd[r->fd] = fd[r->fd] = src < 0 ? INVALID_HANDLE_VALUE : fd[src];
        rs->fdset[r->fd] = 1;
        continue;
      }
    }
    if (r->kind == R_IN || r->kind == R_OUT || r->kind == R_APPEND ||
        r->kind == R_BOTH || r->kind == R_BOTH_APPEND || r->kind == R_RDWR) {
      if (!path) path = sb_expand_plain(sh, r->target);
      if (sb_expand_ambiguous) {
        io_eprintf(&SB_IO_STD, "streambash: %s: ambiguous redirect\n", path);
        rs_close(rs);
        return 0;
      }
    }
    HANDLE h = INVALID_HANDLE_VALUE;
    if (r->kind == R_IN) {
      h = open_read(path, &rs->io);
    } else if (r->kind == R_RDWR) {
      h = open_rdwr(path);
    } else if (r->kind == R_OUT) {
      h = open_write(path,0,(sh->flags & SB_NOCLOBBER) && !r->clobber);
    } else if (r->kind == R_APPEND) {
      h = open_write(path,1,0);
    } else if (r->kind == R_BOTH || r->kind == R_BOTH_APPEND) {
      h = open_write(path,r->kind==R_BOTH_APPEND,sh->flags & SB_NOCLOBBER);
      if (h != INVALID_HANDLE_VALUE) {
        fd[1] = h;
        fd[2] = h;
        rs->fd[1] = h;
        rs->fd[2] = h;
        rs->fdset[1] = 1;
        rs->fdset[2] = 1;
      }
    } else if (r->kind == R_HEREDOC) {
      char *body = r->hd_expand ? sb_expand_heredoc(sh, r->hd) : r->hd;
      h = temp_with_data(sh, body, strlen(body));
    } else if (r->kind == R_HERESTR) {
      /* here-string 只展开，不切分/不 glob：`cat <<< *` 输出字面 *。 */
      char *body = sb_expand_assign(sh, r->target);
      Sbuf b;
      sbuf_init(&b);
      sbuf_adds(&b, body);
      sbuf_addc(&b, '\n');
      h = temp_with_data(sh, b.p, b.len);
      free(b.p);

    } else if (r->kind == R_PROCFD) {
      if (r->dup_fd) {
        IO sink = *base;
        if (CreatePipe(&sink.in, &h, NULL, 0)) {
          DWORD pid;
          if (spawn_subshell(sh, r->hd, strlen(r->hd), &sink, &pid)) {
            CloseHandle(h);
            h = INVALID_HANDLE_VALUE;
          } else rs->consumers[rs->nconsumers++] = pid;
          CloseHandle(sink.in);
        } else h = INVALID_HANDLE_VALUE;
      } else {
        char *cap = sb_capture(sh, r->hd, strlen(r->hd));
        h = temp_with_data(sh, cap, strlen(cap));
      }
    }
    if (h == INVALID_HANDLE_VALUE) {
      io_eprintf(&SB_IO_STD, "streambash: %s: cannot open for redirection\n",
                 path != NULL ? path : (r->hd != NULL ? r->hd : "redirection"));
      rs_close(rs);
      return 0;
    }
    if (r->kind == R_IN || r->kind == R_OUT || r->kind == R_APPEND || r->kind == R_RDWR) {
      if (r->fd >= 0 && r->fd <= 15) {
        fd[r->fd] = h;
        rs->fd[r->fd] = h;
        rs->fdset[r->fd] = 1;
      }
      rs_own(rs, h);
    } else if (r->kind == R_HEREDOC || r->kind == R_HERESTR || r->kind == R_PROCFD) {
      fd[r->fd] = rs->fd[r->fd] = h;
      rs->fdset[r->fd] = 1;
      rs_own(rs, h);
    } else if (r->kind == R_BOTH || r->kind == R_BOTH_APPEND) {
      rs_own(rs, h);
    }
  }
  rs->io.in = fd[0];
  rs->io.out = fd[1];
  rs->io.err = fd[2];
  return 1;
}

/* --------------------------------------------------------------- helpers */

static int is_assignment(const Word *w, size_t *eq) {
  size_t i = 0;
  if (w->len == 0) return 0;
  char c = w->s[0];
  if (w->q[0] != Q_NONE) return 0;
  if (!((c >= 'A' && c <= 'Z') || (c >= 'a' && c <= 'z') || c == '_')) return 0;
  for (i = 1; i < w->len; i++) {
    c = w->s[i];
    if (c == '=' && w->q[i] == Q_NONE) { *eq = i; return 1; }
    if (c == '+' && w->q[i] == Q_NONE && i+1 < w->len &&
        w->s[i+1] == '=' && w->q[i+1] == Q_NONE) { *eq = i+1; return 1; }
    if (w->q[i] != Q_NONE) return 0;
    if (!((c >= 'A' && c <= 'Z') || (c >= 'a' && c <= 'z') || (c >= '0' && c <= '9') || c == '_')) return 0;
  }
  return 0;
}

/* Indexed assignment, including arithmetic subscripts and +=. */
static int parse_array_elem(Shell *sh, const Word *w, char **name_out, int *idx_out, size_t *eq_out) {
  size_t i = 0;
  if (w->len < 5 || w->q[0] != Q_NONE) return 0;
  char c = w->s[0];
  if (!((c >= 'A' && c <= 'Z') || (c >= 'a' && c <= 'z') || c == '_')) return 0;
  for (i = 1; i < w->len; i++) {
    c = w->s[i];
    if (w->q[i] != Q_NONE) return 0;
    if (c == '[') break;
    if (!((c >= 'A' && c <= 'Z') || (c >= 'a' && c <= 'z') || (c >= '0' && c <= '9') || c == '_')) return 0;
  }
  if (i >= w->len || w->s[i] != '[') return 0;
  size_t name_len = i;
  i++;
  size_t ds = i;
  while (i < w->len && w->s[i] != ']') i++;
  if (i == ds || i+1 >= w->len || w->q[i]!=Q_NONE) return 0;
  size_t eq=i+1;
  if (w->s[eq]=='+' && w->q[eq]==Q_NONE) eq++;
  if (eq>=w->len || w->s[eq]!='=' || w->q[eq]!=Q_NONE) return 0;
  *name_out = sb_strndup(w->s, name_len);
  char *val = sb_eval_arith_text(sh, sb_strndup(w->s + ds, i - ds));
  int idx = val ? (int)strtol(val,NULL,10) : -1048577;
  if (idx < 0) idx += sb_array_len(sh,*name_out);
  *idx_out = idx;
  *eq_out = eq;
  return 1;
}

static char *assign_value(Shell *sh, const Word *w, size_t eq) {
  Word v;
  v.s = w->s + eq + 1;
  v.q = w->q + eq + 1;
  v.len = w->len - eq - 1;
  v.quoted = w->quoted;
  /* 赋值 RHS 不做字段切分 / 通配：x=$(printf "a\nb\n") 必须保留换行，
   * x=* 必须保存字面 *。 */
  char *value = sb_expand_assign(sh,&v);
  if (eq && w->s[eq-1] == '+' && !memchr(w->s,'[',eq)) {
    const char *before = sb_var_get(sh,sb_strndup(w->s,eq-1));
    if (before) return sb_strfmt("%s%s",before,value);
  }
  return value;
}

typedef struct { char *name; char *value; } Assign;

typedef struct {
  char **argv;
  int argc, cap;
  Assign *assign;
  int nassign, acap;
} Cmd;

static void cmd_push(Cmd *c, char *s) {
  if (c->argc + 1 >= c->cap) {
    c->cap = c->cap == 0 ? 8 : c->cap * 2;
    char **next = (char **)sb_alloc(sizeof(char *) * (size_t)c->cap);
    if (c->argc > 0) memcpy(next, c->argv, sizeof(char *) * (size_t)c->argc);
    c->argv = next;
  }
  c->argv[c->argc++] = s;
}

static void cmd_assign(Cmd *c, char *name, char *value) {
  if (c->nassign + 1 >= c->acap) {
    c->acap = c->acap == 0 ? 4 : c->acap * 2;
    Assign *next = (Assign *)sb_alloc(sizeof(Assign) * (size_t)c->acap);
    if (c->nassign > 0) memcpy(next, c->assign, sizeof(Assign) * (size_t)c->nassign);
    c->assign = next;
  }
  c->assign[c->nassign].name = name;
  c->assign[c->nassign].value = value;
  c->nassign++;
}

static void build_cmd(Shell *sh, Node *n, Cmd *c) {
  memset(c, 0, sizeof(*c));
  int saw_cmd = 0;
  for (int i = 0; i < n->u.simple.argc; i++) {
    Word *w = n->u.simple.argv[i];
    size_t eq = 0;
    if (!saw_cmd && is_assignment(w, &eq)) {
      cmd_assign(c, sb_strndup(w->s, eq - (w->s[eq-1] == '+')), assign_value(sh, w, eq));
      continue;
    }
    saw_cmd = 1;
    /* In assignment builtins, the RHS keeps spaces, empty fields and glob
     * characters. Ordinary arguments still use the full expansion path. */
    if (c->argc && is_assignment(w,&eq) &&
        (!strcmp(c->argv[0],"export") || !strcmp(c->argv[0],"local") ||
         !strcmp(c->argv[0],"declare") || !strcmp(c->argv[0],"typeset") ||
         !strcmp(c->argv[0],"readonly"))) {
      size_t len=eq-(w->s[eq-1]=='+');
      cmd_push(c,sb_strfmt("%.*s=%s",(int)len,w->s,assign_value(sh,w,eq)));
      continue;
    }
    FieldList fl;
    fields_init(&fl);
    sb_expand_word(sh,w,&fl);
    for (int k = 0; k < fl.n; k++) cmd_push(c, fl.v[k].v);
  }
  cmd_push(c, NULL);
  c->argc--;
}

/* Apply/restore temporary assignments around a command. */
typedef struct { char *name; char *old; int had, exported; } SavedVar;

static SavedVar *save_assigns(Shell *sh, Cmd *c) {
  SavedVar *sv = (SavedVar *)sb_alloc(sizeof(SavedVar) * (size_t)(c->nassign + 1));
  for (int i = 0; i < c->nassign; i++) {
    Var *v = find_var(sh, c->assign[i].name);
    sv[i].name = c->assign[i].name;
    sv[i].had = v != NULL;
    sv[i].exported = v ? v->exported : 0;
    sv[i].old = v != NULL ? v->value : NULL;
    sb_var_set(sh, c->assign[i].name, c->assign[i].value, 1);
  }
  return sv;
}

static void restore_assigns(Shell *sh, Cmd *c, SavedVar *sv) {
  for (int i = c->nassign - 1; i >= 0; i--) {
    if (sv[i].had) sb_var_set(sh, sv[i].name, sv[i].old, sv[i].exported);
    else sb_var_unset(sh, sv[i].name);
  }
}

static int run_external(Shell *sh, Cmd *c, IO *io, const char *resolved) {
  if (c->argc == 0) return 0;
  DWORD pid = 0;
  int spawn_status = sb_spawn_resolved(sh, c->argv, c->argc, io, NULL, &pid, resolved);
  if (spawn_status != 0) {
    return 127;
  }
  int status = 127;
  if (sb_wait(sh, pid, &status) != 0) return 124;
  return status;
}

static int run_function(Shell *sh, Func *f, char **argv, int argc, IO *io) {
  if (sh->func_depth >= 48) { io_ewrites(io, "streambash: function recursion limit exceeded\n"); return 1; }
  char **saved_pos = sh->pos;
  int saved_n = sh->npos;
  int saved_ret = sh->has_return;
  int saved_ret_val = sh->func_return;
  sh->pos = argv + 1;
  sh->npos = argc - 1;
  sh->func_depth++;
  sh->has_return = 0;
  int mark = sb_locals_mark(sh);
  RedirState rs;
  IO *eff = io;
  if (f->redirs != NULL) {
    if (!apply_redirs(sh, f->redirs, io, &rs)) {
      sb_locals_restore(sh, mark);
      sh->func_depth--;
      sh->pos = saved_pos;
      sh->npos = saved_n;
      return 1;
    }
    eff = &rs.io;
  }
  FdScope scope;
  if (eff != io) scope_enter(sh, &rs, &scope);
  int status = sb_exec_node(sh, f->body, eff);
  if (eff != io) { scope_leave(sh, &rs, &scope); rs_close(&rs); }
  if (sh->has_return) status = sh->func_return;
  sh->has_return = saved_ret;
  sh->func_return = saved_ret_val;
  sb_locals_restore(sh, mark);
  sh->func_depth--;
  sh->pos = saved_pos;
  sh->npos = saved_n;
  return status;
}

static int exec_simple(Shell *sh, Node *n, IO *io) {
  if (sh->exit_requested) return sh->exit_code;
  sh->cmdsub_status = 0;
  /* 独立的 a[i]=v（没有命令）直接写数组。 */
  if (n->u.simple.argc == 1) {
    size_t aeq = 0;
    char *aname = NULL;
    int aidx = 0;
    if (parse_array_elem(sh, n->u.simple.argv[0], &aname, &aidx, &aeq)) {
      Word *word=n->u.simple.argv[0];
      char *value=assign_value(sh,word,aeq);
      if (sh->exit_requested) return sh->exit_code;
      if (word->s[aeq-1]=='+' && aidx>=0) {
        const char *before=sb_array_get(sh,aname,aidx);
        if (before) value=sb_strfmt("%s%s",before,value);
      }
      sb_array_set(sh,aname,aidx,value);
      return sh->exit_requested ? sh->exit_code : sh->cmdsub_status;
    }
  }
  // Assignment-only lists see earlier bindings in the same list. Arguments of
  // a command with an assignment prefix must still see the outer environment.
  int assignments = 0;
  size_t eq;
  while (assignments < n->u.simple.argc && is_assignment(n->u.simple.argv[assignments], &eq)) assignments++;
  if (assignments && assignments == n->u.simple.argc) {
    for (int i = 0; i < assignments; i++) {
      Word *word = n->u.simple.argv[i];
      is_assignment(word, &eq);
      char *value = assign_value(sh, word, eq);
      if (sh->exit_requested) return sh->exit_code;
      char *name = sb_strndup(word->s, eq - (word->s[eq-1] == '+'));
      SbArray *a = find_array(sh,name);
      if (a && a->n) sb_array_set(sh,name,0,value);
      else sb_var_set(sh,name,value,-1);
    }
    return sh->cmdsub_status;
  }
  Cmd c;
  build_cmd(sh, n, &c);
  if (sh->exit_requested) return sh->exit_code; /* 算术展开错误等已在展开期失败 */
  if (c.argc > 0) sh->last_arg = c.argv[c.argc - 1];
  if (c.argc == 0) {
    for (int i = 0; i < c.nassign; i++) sb_var_set(sh, c.assign[i].name, c.assign[i].value, -1);
    /* x=$(false) 的退出状态取命令替换的状态（set -e 也依赖它）。 */
    return sh->cmdsub_status;
  }

  SavedVar *sv = save_assigns(sh, &c);
  int status;
  const char *name = c.argv[0];
  Func *f = find_func(sh, name);
  /* bash：函数优先于同名内建（echo(){...}; echo hi 走函数）。 */
  if (f != NULL) {
    status = run_function(sh, f, c.argv, c.argc, io);
  } else if (sb_builtin_p(sh, name)) {
    status = sb_builtin_run(sh, name, c.argv, c.argc, io);
  } else {
    char *resolved = sb_resolve_command(sh, name);
    if (resolved == NULL) {
      if (!sh->no_fallback) {
        int st;
        /* Expansion and redirections have already happened. Replaying
         * n->src here would repeat command substitutions and file writes. */
        if (sb_run_git_bash(sh,NULL,c.argv,c.argc,io,&st)) {
          io_eprintf(io,"[streambash] '%s' is not built in; ran with Git Bash fallback\n",name);
          restore_assigns(sh,&c,sv);
          return st;
        }
      }
      io_eprintf(io, "streambash: %s: command not found\n", name);
      restore_assigns(sh, &c, sv);
      sh->last_status = 127;
      return 127;
    }
    status = run_external(sh, &c, io, resolved);
  }
  restore_assigns(sh, &c, sv);
  sh->last_status = status;
  return status;
}

/* --------------------------------------------------------------- pipeline */

static int flatten_pipe(Node *n, Node **out, int cap, int at) {
  if (n->kind == N_PIPE) {
    at = flatten_pipe(n->u.bin.left, out, cap, at);
    if (at < 0) return -1;
    return flatten_pipe(n->u.bin.right, out, cap, at);
  }
  if (at >= cap) return -1;
  out[at] = n;
  return at + 1;
}

static int spawn_subshell(Shell *sh, const char *src, size_t len, IO *io, DWORD *pid) {  const char *dstr = sb_getenv("__SB_DEPTH");
  int depth = dstr != NULL ? atoi(dstr) : 0;
  if (depth > 32) {
    io_eprintf(&SB_IO_STD, "streambash: subshell nesting limit reached (32)\n");
    return 1;
  }
  Sbuf vars, funcs, pos;
  meta_begin(sh, &vars, &funcs, &pos);
  inject_meta(sh, &vars, &funcs, &pos);
  sb_var_set(sh, "__SB_DEPTH", sb_strfmt("%d", depth + 1), 1);
  if (sb_getenv("STREAMBASH_DEBUG") != NULL) {
    io_eprintf(&SB_IO_STD, "[sb] sub depth=%d len=%zu funcs=%zu pos=%d\n", depth, len,
               funcs.len, sh->npos);
  }
  char *self = sb_self_path();
  char *text = sb_strndup(src, len);
  char *argv[6];
  argv[0] = self;
  argv[1] = "--sub";
  argv[2] = "-c";
  argv[3] = text;
  int argc = 4;
  if (sh->no_fallback) argv[argc++] = "--no-fallback";
  argv[argc] = NULL;
  int rc = sb_spawn(sh, argv, argc, io, NULL, pid);
  drop_meta(sh);
  free(vars.p); free(funcs.p); free(pos.p);
  return rc;
}

/* 管道/后台的子 shell 用 --sub 重新解析源码，但 heredoc 正文不存在于源码切片里
 * （它挂在 Redir 上）。因此重建源码时必须把正文与定界符按源码顺序补回去，
 * 否则 `cat <<EOF | wc -l` 在子进程里会拿到空输入。 */
static char *stage_src(const Node *n, size_t *len_out) {
  if (!n->stage && (n->src == NULL || n->src_len == 0)) { *len_out = 0; return NULL; }
  Redir *hd[32];
  int n_hd = 0;
  for (Redir *r = n->redirs; r != NULL && n_hd < 32; r = r->next) {
    if (r->kind == R_HEREDOC) hd[n_hd++] = r;
  }
  const char *src = n->stage ? n->stage : n->src;
  size_t len = n->stage ? n->stage_len : n->src_len;
  if (!n_hd && !n->pipe_err) {
    *len_out = len;
    return sb_strndup(src, len);
  }
  Sbuf b;
  sbuf_init(&b);
  sbuf_add(&b, src, len);
  if (n->pipe_err) sbuf_adds(&b, " 2>&1");
  for (int i = n_hd - 1; i >= 0; i--) { /* 重定向链表是倒序 */
    Redir *r = hd[i];
    sbuf_addc(&b, '\n');
    if (r->hd != NULL && r->hd[0] != 0) {
      sbuf_adds(&b, r->hd);
      if (b.len > 0 && b.p[b.len - 1] != '\n') sbuf_addc(&b, '\n');
    }
    sbuf_adds(&b, r->target != NULL ? r->target->s : "EOF");
    sbuf_addc(&b, '\n');
  }
  *len_out = b.len;
  char *out = sb_strndup(b.p, b.len); /* arena 拷贝，调用方不 free */
  free(b.p);
  return out;
}

static int exec_pipeline(Shell *sh, Node *n, IO *io) {
  IO base = sh_base_io(sh, io);
  io = &base;
  Node *stages[32];
  int count = flatten_pipe(n, stages, 32, 0);
  if (count <= 0) {
    io_eprintf(io, "streambash: pipeline too long\n");
    return 2;
  }
  HANDLE rd[32] = {0}, wr[32] = {0};
  for (int i = 0; i < count - 1; i++) {
    SECURITY_ATTRIBUTES sa = { sizeof(sa), NULL, TRUE };
    if (!CreatePipe(&rd[i], &wr[i], &sa, 65536)) {
      io_eprintf(io, "streambash: cannot create pipe\n");
      for (int j = 0; j < i; j++) { CloseHandle(rd[j]); CloseHandle(wr[j]); }
      return 1;
    }
    SetHandleInformation(rd[i], HANDLE_FLAG_INHERIT, HANDLE_FLAG_INHERIT);
    SetHandleInformation(wr[i], HANDLE_FLAG_INHERIT, HANDLE_FLAG_INHERIT);
  }
  DWORD pids[32] = {0};
  int status[32] = {0};
  if (sb_getenv("STREAMBASH_DEBUG") != NULL) io_eprintf(io, "[sb] pipeline stages=%d\n", count);
  for (int i = 0; i < count; i++) {
    IO sio;
    sio.in = i == 0 ? io->in : rd[i - 1];
    sio.out = i == count - 1 ? io->out : wr[i];
    sio.err = io->err;
    Node *st = stages[i];
    DWORD pid = 0;
    if (sb_getenv("STREAMBASH_DEBUG") != NULL) {
      io_eprintf(io, "[sb] stage %d/%d kind=%d src=%.*s\n", i + 1, count, st->kind,
                 (int)(st->src_len > 40 ? 40 : st->src_len), st->src == NULL ? "" : st->src);
    }

    Cmd c;
    memset(&c, 0, sizeof(c));
    /* Expanding substitutions here could execute them again in a native child. */
    if (st->kind == N_SIMPLE && st->src != NULL &&
        memchr(st->src, '$', st->src_len) == NULL && memchr(st->src, '`', st->src_len) == NULL) {
      build_cmd(sh, st, &c);
    }

    const char *external = NULL;
    if (st->kind == N_SIMPLE && c.argc > 0 && !c.nassign &&
        !sb_builtin_p(sh,c.argv[0]) && !find_func(sh,c.argv[0]))
      external = sb_resolve_command(sh,c.argv[0]);

    for (Redir *r = st->redirs; r; r = r->next) if (r->kind == R_PROCFD) external = NULL;
    if (external) {
      RedirState rs;
      if (!apply_redirs(sh, st->redirs, &sio, &rs)) {
        status[i] = 1;
      } else {
        if (st->pipe_err) rs.io.err = rs.io.out;
        SavedVar *sv = save_assigns(sh, &c);
        int rc = sb_spawn_resolved(sh, c.argv, c.argc, &rs.io, NULL, &pid, external);
        restore_assigns(sh, &c, sv);
        rs_close(&rs);
        if (rc != 0) status[i] = 127;
      }
    } else if (st->stage || (st->src != NULL && st->src_len > 0)) {
      size_t sub_len = 0;
      char *sub_src = stage_src(st, &sub_len);
      if (sub_src == NULL || sub_len == 0 || spawn_subshell(sh, sub_src, sub_len, &sio, &pid) != 0) status[i] = 127;
    } else {
      io_eprintf(io, "streambash: pipeline stage has no source\n");
      status[i] = 2;
    }
    pids[i] = pid;
    /* Close our copies of the pipe ends used by this stage. */
    if (i > 0) { CloseHandle(rd[i - 1]); rd[i - 1] = NULL; }
    if (i < count - 1) { CloseHandle(wr[i]); wr[i] = NULL; }
  }
  for (int i = 0; i < count - 1; i++) {
    if (rd[i] != NULL) CloseHandle(rd[i]);
    if (wr[i] != NULL) CloseHandle(wr[i]);
  }
  int pipefail_status = 0;
  for (int i = 0; i < count; i++) {
    if (pids[i] != 0 && sb_wait(sh, pids[i], &status[i]) != 0) return 124;
    if (status[i] != 0) pipefail_status = status[i];
  }
  sb_array_clear(sh,"PIPESTATUS");
  for (int i=0; i<count; i++) sb_array_set(sh,"PIPESTATUS",i,sb_strfmt("%d",status[i]));
  return sh->opt_pipefail ? pipefail_status : status[count - 1];
}

/* ------------------------------------------------------------------ [[ ]] */

/* 执行期的条件表达式求值器。解析阶段只保存 [[ ... ]] 之间的原文，这里用
 * lexer 重新切词，再按 bash 的优先级求值：
 *   or := and ('||' and)* ; and := not ('&&' not)* ; not := '!' not | '(' or ')' | primary
 * primary 支持单目文件/字符串谓词、==/!=/=~、<、>、数值比较与单字符串真值。 */
typedef struct {
  Lexer lx;
  Token tok;
  int has;
  Shell *sh;
  IO *io;
  int err, skip;
} CondState;

static Token *cond_peek(CondState *c) {
  if (!c->has) {
    for (;;) {
      if (!lex_next(&c->lx, &c->tok)) { c->tok.kind = TK_EOF; break; }
      if (c->tok.kind != TK_NL) break;
    }
    c->has = 1;
  }
  return &c->tok;
}

static void cond_adv(CondState *c) { c->has = 0; }

static int cond_is_word(CondState *c, const char *s) {
  Token *t = cond_peek(c);
  if (t->kind != TK_WORD) return 0;
  size_t n = strlen(s);
  if (t->word.len != n || memcmp(t->word.s, s, n) != 0) return 0;
  for (size_t i = 0; i < n; i++) if (t->word.q[i] != Q_NONE) return 0;
  return 1;
}

static int cond_is_op(CondState *c, const char *s) {
  Token *t = cond_peek(c);
  return t->kind == TK_OP && strcmp(t->op, s) == 0;
}

static int cond_unary(CondState *c, const char *op, Word *w) {
  char *p = sb_expand_assign(c->sh, w);
  if (strcmp(op, "-z") == 0) return p[0] == 0;
  if (strcmp(op, "-n") == 0) return p[0] != 0;
  if (strcmp(op, "-e") == 0 || strcmp(op, "-a") == 0)
    return sb_file_exists(p) || sb_dir_exists(p);
  if (strcmp(op, "-f") == 0) return sb_file_exists(p);
  if (strcmp(op, "-d") == 0) return sb_dir_exists(p);
  if (strcmp(op, "-s") == 0) return sb_file_size(p) > 0;
  if (strcmp(op, "-r") == 0) return sb_file_exists(p) || sb_dir_exists(p);
  if (strcmp(op, "-w") == 0)
    return (sb_file_exists(p) || sb_dir_exists(p)) && !sb_file_readonly(p);
  if (strcmp(op, "-x") == 0) {
    if (sb_dir_exists(p)) return 1;
    const char *base = sb_base_name(p);
    const char *dot = strrchr(base, '.');
    if (dot == NULL) return 0;
    return sb_ci_eq(dot, ".exe") || sb_ci_eq(dot, ".bat") || sb_ci_eq(dot, ".cmd")
        || sb_ci_eq(dot, ".com");
  }
  if (strcmp(op, "-L") == 0 || strcmp(op, "-h") == 0) return 0; /* Windows 无符号链接语义 */
  if (strcmp(op, "-t") == 0) return 0;
  if (strcmp(op, "-o") == 0) {
    if (strcmp(p, "pipefail") == 0) return c->sh->opt_pipefail != 0;
    if (strcmp(p, "errexit") == 0) return c->sh->opt_e != 0;
    if (strcmp(p, "nounset") == 0) return c->sh->opt_u != 0;
    return 0;
  }
  io_eprintf(c->io, "streambash: [[: unknown unary operator %s\n", op);
  c->err = 1;
  return 0;
}

static int cond_primary(CondState *c) {
  Token *t = cond_peek(c);
  if (t->kind == TK_EOF || t->kind == TK_OP) {
    io_eprintf(c->io, "streambash: [[: expected an expression\n");
    c->err = 1;
    return 0;
  }
  Word lhs = t->word;
  /* 单目谓词：`-f file`、`-z "$x"`。单独的 `-f` 仍按非空字符串处理。 */
  if (lhs.len >= 2 && lhs.s[0] == '-' && lhs.q[0] == Q_NONE) {
    char *op = sb_strndup(lhs.s, lhs.len);
    cond_adv(c);
    Token *nx = cond_peek(c);
    if (nx->kind == TK_WORD) {
      Word rhs = nx->word;
      cond_adv(c);
      return c->skip ? 0 : cond_unary(c, op, &rhs);
    }
    /* 不是单目谓词：把 `-f` 当作普通字符串，继续检查二元运算。 */
    return !c->skip && lhs.len != 0;
  }
  cond_adv(c);

  Token *b = cond_peek(c);
  const char *op = NULL;
  if (b->kind == TK_WORD) {
    static const char *words[] = { "==", "=", "!=", "=~", "-eq", "-ne", "-lt", "-le", "-gt", "-ge", NULL };
    for (int i = 0; words[i] != NULL; i++) {
      if (b->word.len == strlen(words[i]) && memcmp(b->word.s, words[i], b->word.len) == 0) {
        int quoted = 0;
        for (size_t k = 0; k < b->word.len; k++) if (b->word.q[k] != Q_NONE) quoted = 1;
        if (!quoted) { op = words[i]; break; }
      }
    }
  } else if (b->kind == TK_OP && (strcmp(b->op, "<") == 0 || strcmp(b->op, ">") == 0)) {
    op = b->op;
  }
  if (op == NULL) {
    if (c->skip) return 0;
    char *v = sb_expand_assign(c->sh, &lhs);
    return v[0] != 0;
  }
  /* 记下运算符：cond_peek 会复用 c->tok，不能保留指向 tok.op 的指针。 */
  char opbuf[8];
  snprintf(opbuf, sizeof(opbuf), "%s", op);
  const char *opname = opbuf;
  cond_adv(c);
  Token *rt = cond_peek(c);
  if (rt->kind != TK_WORD) {
    io_eprintf(c->io, "streambash: [[: missing right operand for %s\n", opname);
    c->err = 1;
    return 0;
  }
  Word rhs_w = rt->word;
  cond_adv(c);

  if (c->skip) return 0;
  char *lv = sb_expand_assign(c->sh, &lhs);
  if (strcmp(opname, "==") == 0 || strcmp(opname, "=") == 0) {
    char *pat = sb_expand_pattern(c->sh, &rhs_w);
    return sb_glob_match(pat, lv, 0);
  }
  if (strcmp(opname, "!=") == 0) {
    char *pat = sb_expand_pattern(c->sh, &rhs_w);
    return !sb_glob_match(pat, lv, 0);
  }
  if (strcmp(opname, "=~") == 0) {
    char *pat = sb_expand_pattern(c->sh, &rhs_w);
    SbRegex *rx=sb_regex_compile(pat,0);
    if (!rx) { c->err=1; return 0; }
    return sb_regex_find(rx,lv,0,0,0,NULL,NULL);
  }
  char *rv = sb_expand_assign(c->sh, &rhs_w);
  if (strcmp(opname, "<") == 0) return strcmp(lv, rv) < 0;
  if (strcmp(opname, ">") == 0) return strcmp(lv, rv) > 0;
  char *left = sb_arith_value(c->sh, *lv ? lv : "0");
  char *right = sb_arith_value(c->sh, *rv ? rv : "0");
  if (!left || !right) { c->err = 1; return 0; }
  long long a = strtoll(left, NULL, 10), bb = strtoll(right, NULL, 10);
  if (strcmp(opname, "-eq") == 0) return a == bb;
  if (strcmp(opname, "-ne") == 0) return a != bb;
  if (strcmp(opname, "-lt") == 0) return a < bb;
  if (strcmp(opname, "-le") == 0) return a <= bb;
  if (strcmp(opname, "-gt") == 0) return a > bb;
  if (strcmp(opname, "-ge") == 0) return a >= bb;
  return 0;
}

static int cond_or(CondState *c);

static int cond_not(CondState *c) {
  if (cond_is_word(c, "!")) {
    cond_adv(c);
    return !cond_not(c);
  }
  if (cond_is_op(c, "(")) {
    cond_adv(c);
    int v = cond_or(c);
    if (!cond_is_op(c, ")")) { c->err = 1; return 0; }
    cond_adv(c);
    return v;
  }
  return cond_primary(c);
}

static int cond_and(CondState *c) {
  int v = cond_not(c);
  while (!c->err && cond_is_op(c, "&&")) {
    cond_adv(c);
    int saved = c->skip;
    c->skip |= !v;
    int r = cond_not(c);
    c->skip = saved;
    v = v && r;
  }
  return v;
}

static int cond_or(CondState *c) {
  int v = cond_and(c);
  while (!c->err && cond_is_op(c, "||")) {
    cond_adv(c);
    int saved = c->skip;
    c->skip |= v != 0;
    int r = cond_and(c);
    c->skip = saved;
    v = v || r;
  }
  return v;
}

static int cond_eval_text(Shell *sh, IO *io, const char *text) {
  CondState c;
  memset(&c, 0, sizeof(c));
  c.sh = sh;
  c.io = io;
  lex_init(&c.lx, text, strlen(text));
  int v = cond_or(&c);
  if (!c.err && cond_peek(&c)->kind != TK_EOF) {
    io_eprintf(io, "streambash: [[: unexpected token\n");
    c.err = 1;
  }
  if (c.err) return 2;
  return v ? 0 : 1;
}

/* ------------------------------------------------------------------ exec */

/* 当前 shell 的有效标准流：优先使用 `exec >file` 等持久重定向。 */
static IO sh_base_io(Shell *sh, IO *io) {
  IO b = *io;
  if (sh->pfd_set[0]) b.in = sh->pfd[0];
  if (sh->pfd_set[1]) b.out = sh->pfd[1];
  if (sh->pfd_set[2]) b.err = sh->pfd[2];
  return b;
}

static int node_is_exec_only(Node *n) {
  if (n->kind != N_SIMPLE || n->redirs == NULL || n->u.simple.argc != 1) return 0;
  Word *w = n->u.simple.argv[0];
  return w->len == 4 && w->q[0] == Q_NONE && memcmp(w->s, "exec", 4) == 0;
}

/* `exec >log 2>&1` / `exec 3>f`：把重定向结果装进 Shell 的持久 fd 表。
 * 不带命令的 exec 是唯一会改变后续命令标准流的语法。 */
static int exec_persist(Shell *sh, Redir *list, IO *io) {
  for (Redir *r = list; r; r = r->next) if (r->kind == R_PROCFD && r->dup_fd) {
    io_ewrites(io, "exec: persistent output process substitution unsupported\n");
    return 2;
  }
  IO base = sh_base_io(sh, io);
  RedirState rs;
  if (!apply_redirs(sh, list, &base, &rs)) return 1;
  /* Snapshot every alias before replacing any old descriptor. */
  HANDLE copies[16] = {0};
  for (int i = 0; i < 16; ++i) if (rs.fdset[i] && rs.fd[i] != INVALID_HANDLE_VALUE) {
    copies[i] = clone_fd(rs.fd[i]);
    if (copies[i] == INVALID_HANDLE_VALUE) {
      for (int j = 0; j < i; ++j) if (copies[j]) CloseHandle(copies[j]);
      rs_close(&rs);
      return 1;
    }
  }
  for (int i = 0; i < 16; ++i) if (rs.fdset[i]) {
    if (sh->pfd_owned[i]) CloseHandle(sh->pfd[i]);
    sh->pfd[i] = copies[i] ? copies[i] : INVALID_HANDLE_VALUE;
    sh->pfd_set[i] = 1;
    sh->pfd_owned[i] = copies[i] != NULL;
  }
  rs_close(&rs);
  return 0;
}

static int exec_n(Shell *sh, Node *n, IO *io);

static int exec_n_inner(Shell *sh, Node *n, IO *io) {
  switch (n->kind) {
    case N_SIMPLE: {
      if (node_is_exec_only(n)) return exec_persist(sh, n->redirs, io);
      IO base = sh_base_io(sh, io);
      RedirState rs;
      if (!apply_redirs(sh, n->redirs, &base, &rs)) return 1;
      FdScope scope;
      if (n->redirs) scope_enter(sh, &rs, &scope);
      int st = exec_simple(sh, n, &rs.io);
      if (n->redirs) scope_leave(sh, &rs, &scope);
      rs_close(&rs);
      return st;
    }
    case N_SEQ: {
      int st = 0;
      for (int i = 0; i < n->u.seq.n; i++) {
        st = exec_n(sh, n->u.seq.items[i], io);
        sh->last_status = st;
        if (sh->exit_requested) return sh->exit_code;
        if (sh->loop_break != 0) return st;
        if (sh->has_return) return st; /* source/函数里的 return 立即结束当前列表 */
        if (st != 0 && sh->opt_e && !sh->no_errexit && !sh->errexit_exempt) {
          sh->exit_requested = 1;
          sh->exit_code = st;
          return st;
        }
      }
      return st;
    }
    case N_AND: {
      sh->no_errexit++;
      int left = exec_n(sh, n->u.bin.left, io);
      sh->no_errexit--;
      sh->last_status = left;
      if (sh->exit_requested || sh->has_return || sh->loop_break) return left;
      if (left == 0) return exec_n(sh, n->u.bin.right, io);
      sh->errexit_exempt = 1;
      return left;
    }
    case N_OR: {
      sh->no_errexit++;
      int left = exec_n(sh, n->u.bin.left, io);
      sh->no_errexit--;
      sh->last_status = left;
      if (sh->exit_requested || sh->has_return || sh->loop_break) return left;
      if (left != 0) return exec_n(sh, n->u.bin.right, io);
      return left;
    }
    case N_PIPE:
      return exec_pipeline(sh, n, io);
    case N_NOT: {
      sh->no_errexit++;
      int st = exec_n(sh, n->u.grp.body, io);
      sh->no_errexit--;
      sh->errexit_exempt = 1;
      return st == 0 ? 1 : 0;
    }
    case N_GROUP:
      return exec_n(sh, n->u.grp.body, io);
    case N_SUBSHELL: {
      if (n->src == NULL || n->src_len == 0) return 0;
      DWORD pid = 0;
      if (spawn_subshell(sh, n->src, n->src_len, io, &pid) != 0) return 127;
      int st = 127;
      if (sb_wait(sh, pid, &st) != 0) return 124;
      return st;
    }
    case N_IF: {
      sh->no_errexit++;
      int cond = exec_n(sh, n->u.ifc.cond, io);
      sh->no_errexit--;
      if (sh->exit_requested || sh->has_return || sh->loop_break) return cond;
      if (cond == 0) return exec_n(sh, n->u.ifc.body, io);
      if (n->u.ifc.els != NULL) return exec_n(sh, n->u.ifc.els, io);
      return 0;
    }
    case N_WHILE: {
      int st = 0;
      for (;;) {
        sh->no_errexit++;
        int cond = exec_n(sh, n->u.loop.cond, io);
        sh->no_errexit--;
        if (sh->exit_requested || sh->has_return || sh->loop_break) return cond;
        if (n->aux ? (cond == 0) : (cond != 0)) break;
        sh->loop_depth++;
        st = exec_n(sh, n->u.loop.body, io);
        sh->loop_depth--;
        if (sh->loop_break > 0) { sh->loop_break--; break; }
        if (sh->loop_break < 0) { sh->loop_break++; continue; }
        if (sh->exit_requested || sh->has_return) break;
      }
      return st;
    }
    case N_SELECT:
    case N_FOR: {
      int st = 0;
      FieldList fl;
      fields_init(&fl);
      if (n->aux) {
        for (int i = 0; i < sh->npos; i++) field_push(&fl, sh->pos[i], NULL, strlen(sh->pos[i]), 1);
      } else {
        for (int i = 0; i < n->u.forc.nwords; i++) {
          FieldList one;
          fields_init(&one);
          sb_expand_word(sh, n->u.forc.words[i], &one);
          for (int k = 0; k < one.n; k++) field_push(&fl, one.v[k].v, NULL, one.v[k].len, 1);
        }
      }
      int menu = n->kind == N_SELECT, show = 1;
      for (int i = 0; menu ? fl.n > 0 : i < fl.n; ) {
        const char *value;
        if (menu) {
          if (show) for (int k = 0; k < fl.n; k++) io_eprintf(io, "%d) %s\n", k+1, fl.v[k].v);
          const char *prompt = sb_var_get(sh, "PS3");
          io_ewrites(io, prompt ? prompt : "#? ");
          Sbuf line;
          sbuf_init(&line);
          if (!sb_read_line(io, &line)) { free(line.p); return 1; }
          show = line.len == 0;
          if (show) { free(line.p); continue; }
          sb_var_set(sh, "REPLY", line.p, -1);
          char *end;
          long choice = strtol(line.p, &end, 10);
          value = !*end && choice > 0 && choice <= fl.n ? fl.v[choice-1].v : "";
          free(line.p);
        } else value = fl.v[i++].v;
        sb_var_set(sh, n->u.forc.var, value, -1);
        sh->loop_depth++;
        st = exec_n(sh, n->u.forc.body, io);
        sh->loop_depth--;
        if (sh->loop_break > 0) { sh->loop_break--; break; }
        if (sh->loop_break < 0) { sh->loop_break++; continue; }
        if (sh->exit_requested || sh->has_return) break;
      }
      /* bash：循环变量保留最后一次迭代的值；空列表才保持原值。 */

      return st;
    }
    case N_CFOR: {
      int st = 0;
      char *init = n->u.cfor.init != NULL ? sb_strdup(n->u.cfor.init) : NULL;
      char *cond = n->u.cfor.cond != NULL ? sb_strdup(n->u.cfor.cond) : NULL;
      char *step = n->u.cfor.step != NULL ? sb_strdup(n->u.cfor.step) : NULL;
      if (init != NULL && init[0] != 0) {
        char *r = sb_eval_arith_text(sh, init);
        if (r == NULL) {
          io_eprintf(io, "streambash: arithmetic syntax error in for init\n");
          return 2;
        }
      }
      for (;;) {
        if (cond != NULL && cond[0] != 0) {
          char *r = sb_eval_arith_text(sh, cond);
          if (r == NULL) {
            io_eprintf(io, "streambash: arithmetic syntax error in for condition\n");
            return 2;
          }
          if (strtoll(r, NULL, 10) == 0) break;
        }
        sh->loop_depth++;
        st = exec_n(sh, n->u.cfor.body, io);
        sh->loop_depth--;
        if (sh->loop_break > 0) { sh->loop_break--; break; }
        if (sh->loop_break < 0) sh->loop_break++;
        if (sh->exit_requested || sh->has_return) break;
        if (step != NULL && step[0] != 0) {
          char *r = sb_eval_arith_text(sh, step);
          if (r == NULL) {
            io_eprintf(io, "streambash: arithmetic syntax error in for step\n");
            return 2;
          }
        }
      }
      return st;
    }
    case N_ARITH: {
      char *text = sb_strndup(n->src != NULL ? n->src : "", n->src_len);
      char *r = sb_eval_arith_text(sh, text);
      if (r == NULL) {
        io_eprintf(io, "streambash: arithmetic syntax error: %s\n", text);
        return 2;
      }
      return strtoll(r, NULL, 10) != 0 ? 0 : 1;
    }
    case N_COND: {
      char *text = sb_strndup(n->src != NULL ? n->src : "", n->src_len);
      return cond_eval_text(sh, io, text);
    }
    case N_ARR: {
      FieldList fl;
      fields_init(&fl);
      for (int i = 0; i < n->u.arr.nwords; i++) sb_expand_word(sh, n->u.arr.words[i], &fl);
      if (!n->u.arr.append) sb_var_unset(sh, n->u.arr.name);
      int base = sb_array_len(sh, n->u.arr.name);
      for (int k = 0; k < fl.n; k++) {
        sb_array_set(sh, n->u.arr.name, base + k, fl.v[k].v);
      }
      return 0;
    }
    case N_TIME: {
      /* Wall time only. Shell CPU counters would exclude child processes. */
      LARGE_INTEGER freq, start, end;
      ULONGLONG ticks = GetTickCount64();
      int precise = QueryPerformanceFrequency(&freq) && freq.QuadPart > 0 &&
                    QueryPerformanceCounter(&start);
      int st = exec_n(sh, n->u.grp.body, io);
      ULONGLONG ms = GetTickCount64() - ticks;
      if (precise && QueryPerformanceCounter(&end) && end.QuadPart >= start.QuadPart)
        ms = (ULONGLONG)((end.QuadPart - start.QuadPart) * 1000.0 / freq.QuadPart + 0.5);
      io_eprintf(io, "real\t%dm%d.%03ds\n", (int)(ms / 60000),
                 (int)((ms / 1000) % 60), (int)(ms % 1000));
      return st;
    }
    case N_CASE: {
      /* case 主题只展开，不切分/不 glob：x='*'; case $x in ... */
      char *subject = sb_expand_assign(sh, n->u.casec.subject);
      int st = 0, executed = 0, force = 0;
      for (int i = 0; i < n->u.casec.nclauses; i++) {
        CaseClause *cl = &n->u.casec.clauses[i];
        int run = force;
        if (!run) {
          for (int k = 0; k < cl->npats && !run; k++) {
            char *pat = sb_expand_pattern(sh, cl->pats[k]);
            if (sb_glob_match(pat, subject, 0)) run = 1;
          }
        }
        force = 0;
        if (!run) continue;
        executed = 1;
        st = exec_n(sh, cl->body, io);
        if (sh->exit_requested || sh->loop_break != 0 || sh->has_return) return st;
        if (cl->fall == 0) return st;
        if (cl->fall == 1) force = 1; /* ;&  无条件执行下一分支 */
        /* fall == 2（;;&）：继续测试后续模式 */
      }
      return executed ? st : 0;
    }
    case N_FUNC: {
      register_func(sh, n->u.func.name, n->u.func.body, n->redirs, n->src, n->src_len);
      return 0;
    }
    case N_COPROC: {
      if (sh->njobs >= 128) { io_ewrites(io, "coproc: too many jobs\n"); return 1; }
      int rd = -1, wr = -1;
      for (int k = 15; k >= 3; --k) if (!sh->pfd[k] || sh->pfd[k] == INVALID_HANDLE_VALUE) {
        if (rd < 0) rd = k;
        else { wr = k; break; }
      }
      if (wr < 0) { io_ewrites(io, "coproc: no free descriptors\n"); return 1; }
      HANDLE in, out;
      IO child = {NULL, NULL, io->err};
      if (!CreatePipe(&child.in, &out, NULL, 0)) return 1;
      if (!CreatePipe(&in, &child.out, NULL, 0)) {
        CloseHandle(child.in); CloseHandle(out); return 1;
      }
      DWORD pid = 0;
      size_t len;
      char *src = stage_src(n->u.func.body, &len);
      int rc = !src || !len || spawn_subshell(sh, src, len, &child, &pid);
      CloseHandle(child.in); CloseHandle(child.out);
      if (rc) { CloseHandle(in); CloseHandle(out); return 127; }
      sh->pfd[rd] = in; sh->pfd[wr] = out;
      sh->pfd_set[rd] = sh->pfd_set[wr] = 1;
      sh->pfd_owned[rd] = sh->pfd_owned[wr] = 1;
      char *name = n->u.func.name;
      sb_array_clear(sh, name);
      sb_array_set(sh, name, 0, sb_strfmt("%d", rd));
      sb_array_set(sh, name, 1, sb_strfmt("%d", wr));
      sb_var_set(sh, sb_strfmt("%s_PID", name), sb_strfmt("%lu", (unsigned long)pid), -1);
      sh->jobs[sh->njobs++] = sh->last_bg = pid;
      return 0;
    }
    case N_BG: {
      if (sh->njobs >= 128) { io_ewrites(io, "too many jobs\n"); return 1; }
      if (n->u.grp.body->src == NULL) return 2;
      DWORD pid = 0;
      size_t sub_len = 0;
      char *sub_src = stage_src(n->u.grp.body, &sub_len);
      if (sub_src != NULL && sub_len > 0 && spawn_subshell(sh, sub_src, sub_len, io, &pid) == 0) {
        sh->jobs[sh->njobs++] = sh->last_bg = pid;
        return 0;
      }
      return 127;
    }
  }
  return 0;
}

/* 复合命令上的重定向必须作用于整个复合体（bash 语义）：
 * `while read ...; done < file` / `{ ...; } > log` / `if ...; fi 2>&1`。
 * 简单命令在 exec_n_inner 的 N_SIMPLE 分支自行 apply；函数定义的重定向在定义时
 * 不生效（bash 同样在调用时应用），因此这里只包复合执行节点。 */
static int exec_n(Shell *sh, Node *n, IO *io) {
  sh->errexit_exempt = 0;
  if (sh->timed_out || sb_expired(sh)) {
    if (!sh->timed_out) {
      sb_kill_job(sh, 124);
      io_ewrites(&SB_IO_STD, "streambash: timed out; process tree killed\n");
    }
    sh->timed_out = sh->exit_requested = 1;
    return sh->exit_code = 124;
  }
  int compound = n->kind == N_GROUP || n->kind == N_SUBSHELL || n->kind == N_IF
    || n->kind == N_WHILE || n->kind == N_SELECT || n->kind == N_FOR || n->kind == N_CFOR || n->kind == N_COND
    || n->kind == N_CASE || n->kind == N_ARITH || n->kind == N_TIME;
  if (!compound || n->redirs == NULL) {
    int result = exec_n_inner(sh,n,io);
    if (n->kind == N_SIMPLE) {
      sb_array_clear(sh,"PIPESTATUS");
      sb_array_set(sh,"PIPESTATUS",0,sb_strfmt("%d",result));
    }
    return result;
  }
  RedirState rs;
  IO base = sh_base_io(sh, io);
  if (!apply_redirs(sh, n->redirs, &base, &rs)) return 1;
  FdScope scope;
  scope_enter(sh, &rs, &scope);
  int st = exec_n_inner(sh, n, &rs.io);
  scope_leave(sh, &rs, &scope);
  rs_close(&rs);
  return st;
}

int sb_exec_node(Shell *sh, Node *n, IO *io) {
  int st = exec_n(sh, n, io);
  sh->last_status = st;
  return st;
}

int sb_exec_text(Shell *sh, const char *src, size_t len, IO *io) {
  Node *root = sb_parse(src, len);
  if (root == NULL) return -1;
  return exec_n(sh, root, io);
}

char *sb_capture(Shell *sh, const char *src, size_t len) {
  SECURITY_ATTRIBUTES sa = { sizeof(sa), NULL, TRUE };
  HANDLE rd = NULL, wr = NULL;
  if (!CreatePipe(&rd, &wr, &sa, 0)) return sb_strdup("");
  SetHandleInformation(wr, HANDLE_FLAG_INHERIT, HANDLE_FLAG_INHERIT);
  IO io;
  io.in = NULL;
  io.out = wr;
  io.err = NULL;
  DWORD pid = 0;
  sh->no_errexit++; /* command substitution does not inherit -e */
  int spawn_status = spawn_subshell(sh, src, len, &io, &pid);
  sh->no_errexit--;
  if (spawn_status != 0) {
    CloseHandle(rd);
    CloseHandle(wr);
    sh->cmdsub_status = 127;
    return sb_strdup("");
  }
  CloseHandle(wr);
  HANDLE ph = sb_take_proc_handle(pid);
  if (ph == NULL) ph = OpenProcess(SYNCHRONIZE, FALSE, pid);
  Sbuf b;
  sbuf_init(&b);
  char buf[65536];
  for (;;) {
    if (sb_expired(sh)) {
      sh->timed_out = 1;
      sb_kill_job(sh, 124);
      io_eprintf(&SB_IO_STD, "streambash: timed out; process tree killed\n");
      break;
    }
    /* Sample child state before the pipe. An empty pipe sampled before child exit
     * can still gain the child's last bytes before WaitForSingleObject returns. */
    int exited = ph != NULL && WaitForSingleObject(ph, 0) == WAIT_OBJECT_0;
    DWORD avail = 0;
    if (!PeekNamedPipe(rd, NULL, 0, NULL, &avail, NULL)) break;
    if (avail > 0) {
      DWORD take = avail > sizeof(buf) ? (DWORD)sizeof(buf) : avail;
      DWORD got = 0;
      if (!ReadFile(rd, buf, take, &got, NULL) || got == 0) break;
      sbuf_add(&b, buf, got);
      if (b.len > (size_t)64 * 1024 * 1024) break;
      continue;
    }
    if (exited) break;
    Sleep(2);
  }
  CloseHandle(rd);
  int st = 0;
  if (ph != NULL) {
    if (!sh->timed_out) {
      DWORD wait_ms = INFINITE;
      if (sh->deadline != 0) {
        ULONGLONG now = GetTickCount64();
        wait_ms = now >= sh->deadline ? 0 : (DWORD)(sh->deadline - now);
      }
      if (WaitForSingleObject(ph, wait_ms) == WAIT_TIMEOUT) {
        sh->timed_out = 1;
        sb_kill_job(sh, 124);
        WaitForSingleObject(ph, 3000);
        io_eprintf(&SB_IO_STD, "streambash: timed out; process tree killed\n");
      }
    }
    DWORD code = 124;
    if (GetExitCodeProcess(ph, &code)) st = (int)(code & 0x7fffffff);
    CloseHandle(ph);
  } else if (!sh->timed_out) {
    sb_wait(sh, pid, &st);
  }
  sh->cmdsub_status = st;
  return sbuf_take(&b);
}

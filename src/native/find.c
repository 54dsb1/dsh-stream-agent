#include "tools.h"
#include <string.h>
#include <stdio.h>
#include <errno.h>
#include <stdlib.h>
#include <wchar.h>

/* ----------------------------------------------------------------- find */

/* Parse all predicates before traversal. Adjacent predicates imply AND.
 * Actions run as encountered, with short circuiting. A command ending
 * in '{} +' has its own pending argv, flushed at a size boundary or EOF. */
enum {
  FP_NAME, FP_INAME, FP_PATH, FP_IPATH, FP_TYPE, FP_TRUE, FP_FALSE,
  FP_PRINT, FP_PRINT0, FP_PRINTF, FP_PRUNE, FP_SIZE, FP_EMPTY,
  FP_DELETE, FP_EXEC, FP_AND, FP_OR, FP_NOT
};

typedef struct FindPred FindPred;
struct FindPred {
  int kind;
  char *pat;
  int type;
  unsigned long long size;
  unsigned unit;
  char **exec_argv;
  int exec_argc, batch, used, capacity;
  size_t bytes, overhead;
  char **args;
  FindPred *l, *r;
};

typedef struct {
  int maxdepth, mindepth, depth_first, explicit_depth, has_prune;
  const char *root;
  Sbuf output;
  IO *io;
  Shell *sh;
  int status;
  int err;
} FindCtx;

static FindPred *fp_new(int kind) {
  FindPred *p = (FindPred *)sb_alloc(sizeof(FindPred));
  memset(p, 0, sizeof(*p));
  p->kind = kind;
  return p;
}

static int find_has_action(const FindPred *p) {
  if (p == NULL) return 0;
  if (p->kind == FP_PRINT || p->kind == FP_PRINT0 || p->kind == FP_PRINTF ||
      p->kind == FP_DELETE || p->kind == FP_EXEC) return 1;
  return find_has_action(p->l) || find_has_action(p->r);
}

static FindPred *find_parse_or(char **argv, int argc, int *pi, FindCtx *f);

static FindPred *find_parse_primary(char **argv, int argc, int *pi, FindCtx *f) {
  const char *a = argv[*pi];
  if (!strcmp(a,"-maxdepth") || !strcmp(a,"-mindepth")) {
    if (++(*pi) >= argc || !*argv[*pi] || strspn(argv[*pi],"0123456789") != strlen(argv[*pi])) {
      io_eprintf(f->io,"find: invalid depth for %s\n",a);
      f->err = 1; return NULL;
    }
    int depth = (int)strtol(argv[(*pi)++],NULL,10);
    if (!strcmp(a,"-maxdepth")) f->maxdepth = depth;
    else f->mindepth = depth;
    return fp_new(FP_TRUE);
  }
  if (!strcmp(a,"-depth")) { f->explicit_depth=f->depth_first=1; (*pi)++; return fp_new(FP_TRUE); }
  if (!strcmp(a,"-print0")) { (*pi)++; return fp_new(FP_PRINT0); }
  if (!strcmp(a,"-prune")) { f->has_prune=1; (*pi)++; return fp_new(FP_PRUNE); }
  if (!strcmp(a,"-empty")) { (*pi)++; return fp_new(FP_EMPTY); }
  if (!strcmp(a,"-printf")) {
    if (++*pi>=argc) { f->err=1; return NULL; }
    FindPred *p=fp_new(FP_PRINTF);
    p->pat=argv[(*pi)++];
    /* Validate before traversing, including when a later action may modify files. */
    for (const char *s=p->pat; *s; ++s) {
      if (*s=='\\' && s[1]) { ++s; continue; }
      if (*s=='%' && (!*++s || !strchr("%pPHfhysd",*s))) { f->err=1; return NULL; }
    }
    return p;
  }
  if (!strcmp(a,"-size")) {
    if (++*pi>=argc) { f->err=1; return NULL; }
    FindPred *p=fp_new(FP_SIZE);
    const char *s=argv[(*pi)++];
    if (*s=='+' || *s=='-') p->type=*s++;
    if (*s<'0' || *s>'9') { f->err=1; return NULL; }
    char *end;
    errno=0;
    p->size=strtoull(s,&end,10);
    if (errno==ERANGE || (*end && end[1])) { f->err=1; return NULL; }
    switch (*end) {
      case 0: case 'b': p->unit=512; break;
      case 'c': p->unit=1; break;
      case 'w': p->unit=2; break;
      case 'k': p->unit=1024; break;
      case 'M': p->unit=1048576; break;
      case 'G': p->unit=1073741824; break;
      default: f->err=1; return NULL;
    }
    return p;
  }
  if (strcmp(a, "-name") == 0 || strcmp(a, "-iname") == 0) {
    if (*pi + 1 >= argc) { f->err = 1; return NULL; }
    FindPred *p = fp_new(a[1] == 'i' ? FP_INAME : FP_NAME);
    p->pat = argv[++(*pi)];
    (*pi)++;
    return p;
  }
  if (strcmp(a, "-path") == 0 || strcmp(a, "-ipath") == 0
      || strcmp(a, "-wholename") == 0 || strcmp(a, "-iwholename") == 0) {
    if (*pi + 1 >= argc) { f->err = 1; return NULL; }
    int ip = (a[1] == 'i');
    FindPred *p = fp_new(ip ? FP_IPATH : FP_PATH);
    p->pat = argv[++(*pi)];
    (*pi)++;
    return p;
  }
  if (strcmp(a, "-type") == 0) {
    if (*pi + 1 >= argc) { f->err = 1; return NULL; }
    FindPred *p = fp_new(FP_TYPE);
    const char *type = argv[++(*pi)];
    if (strlen(type) != 1 || !strchr("fdl",type[0])) {
      io_ewrites(f->io,"find: expected -type f, d or l\n");
      f->err = 1; return NULL;
    }
    p->type = type[0];
    (*pi)++;
    return p;
  }
  if (strcmp(a, "-true") == 0) { (*pi)++; return fp_new(FP_TRUE); }
  if (strcmp(a, "-false") == 0) { (*pi)++; return fp_new(FP_FALSE); }
  if (strcmp(a, "-print") == 0) { (*pi)++; return fp_new(FP_PRINT); }
  if (strcmp(a, "-delete") == 0) { f->depth_first = 1; (*pi)++; return fp_new(FP_DELETE); }
  if (strcmp(a, "-exec") == 0 || strcmp(a, "-execdir") == 0) {
    int start = *pi + 1;
    int j = start;
    while (j<argc && strcmp(argv[j],";")) {
      if (!strcmp(argv[j],"+") && j>start && !strcmp(argv[j-1],"{}")) break;
      j++;
    }
    if (j >= argc || j == start || !strcmp(a,"-execdir")) { f->err = 1; return NULL; }
    FindPred *p = fp_new(FP_EXEC);
    p->exec_argv = argv + start;
    p->batch=!strcmp(argv[j],"+");
    p->exec_argc=j-start-p->batch;
    if (p->exec_argc<1) { f->err=1; return NULL; }
    for (int k=0;k<p->exec_argc;k++) {
      if (p->batch && strstr(p->exec_argv[k],"{}")) { f->err=1; return NULL; }
      p->overhead+=tool_arg_cost(p->exec_argv[k]);
    }
    p->bytes=p->overhead;
    p->capacity=p->exec_argc+(p->batch?16:0);
    p->args=sb_alloc(sizeof(char *)*(size_t)(p->capacity+1));
    if (p->batch) memcpy(p->args,p->exec_argv,sizeof(char *)*(size_t)p->exec_argc);
    *pi = j + 1;
    return p;
  }
  io_eprintf(f->io, "find: unknown predicate '%s'\n", a);
  f->err = 1;
  return NULL;
}

static FindPred *find_parse_unary(char **argv, int argc, int *pi, FindCtx *f) {
  if (*pi >= argc) { f->err = 1; return NULL; }
  const char *a = argv[*pi];
  if (strcmp(a, "!") == 0 || strcmp(a, "-not") == 0) {
    (*pi)++;
    FindPred *p = fp_new(FP_NOT);
    p->l = find_parse_unary(argv, argc, pi, f);
    return p;
  }
  if (strcmp(a, "(") == 0) {
    (*pi)++;
    FindPred *p = find_parse_or(argv, argc, pi, f);
    if (*pi >= argc || strcmp(argv[*pi], ")") != 0) { f->err = 1; return p; }
    (*pi)++;
    return p;
  }
  return find_parse_primary(argv, argc, pi, f);
}

static FindPred *find_parse_and(char **argv, int argc, int *pi, FindCtx *f) {
  FindPred *left = find_parse_unary(argv, argc, pi, f);
  while (left != NULL && f->err == 0 && *pi < argc) {
    const char *a = argv[*pi];
    if (strcmp(a, "-o") == 0 || strcmp(a, "-or") == 0 || strcmp(a, ")") == 0) break;
    if (strcmp(a, "-a") == 0 || strcmp(a, "-and") == 0) (*pi)++;
    FindPred *right = find_parse_unary(argv, argc, pi, f);
    if (right == NULL) break;
    FindPred *n = fp_new(FP_AND);
    n->l = left;
    n->r = right;
    left = n;
  }
  return left;
}

static FindPred *find_parse_or(char **argv, int argc, int *pi, FindCtx *f) {
  FindPred *left = find_parse_and(argv, argc, pi, f);
  while (left != NULL && f->err == 0 && *pi < argc
         && (strcmp(argv[*pi], "-o") == 0 || strcmp(argv[*pi], "-or") == 0)) {
    (*pi)++;
    FindPred *right = find_parse_and(argv, argc, pi, f);
    if (right == NULL) break;
    FindPred *n = fp_new(FP_OR);
    n->l = left;
    n->r = right;
    left = n;
  }
  return left;
}

typedef struct {
  const char *path;
  int depth, prune;
  DWORD attrs;
  unsigned long long size;
} Entry;

static char entry_type(const Entry *e) {
  return (e->attrs & FILE_ATTRIBUTE_REPARSE_POINT) ? 'l' :
         (e->attrs & FILE_ATTRIBUTE_DIRECTORY) ? 'd' : 'f';
}

static void format_entry(FindCtx *f, const Entry *e, const char *fmt) {
  Sbuf *b=&f->output;
  const char *path=e->path;
  for (const char *s=fmt; *s; ++s) {
    if (*s=='%') {
      switch (*++s) {
        case 'p': sbuf_adds(b,path); break;
        case 'P': {
          const char *rel=path+strlen(f->root);
          sbuf_adds(b,*rel=='/' ? rel+1 : rel);
          break;
        }
        case 'H': sbuf_adds(b,f->root); break;
        case 'f': sbuf_adds(b,sb_base_name(path)); break;
        case 'h': sbuf_adds(b,sb_dir_name(path)); break;
        case 'y': sbuf_addc(b,entry_type(e)); break;
        case 'd': sbuf_addf(b,"%d",e->depth); break;
        case 's': sbuf_addf(b,"%llu",e->size); break;
        case '%': sbuf_addc(b,'%'); break;
      }
    } else if (*s=='\\' && s[1]) {
      s++;
      if (*s=='c') { flush_lines(f->io,b); return; }
      if (*s>='0' && *s<='7') {
        int n=*s-'0';
        for (int i=1;i<3 && s[1]>='0' && s[1]<='7';i++) n=n*8+*++s-'0';
        sbuf_addc(b,(char)n);
      } else {
        const char *esc="abfnrtv\\";
        const char *m=strchr(esc,*s);
        if (!m) sbuf_addc(b,'\\');
        sbuf_addc(b,m ? "\a\b\f\n\r\t\v\\"[m-esc] : *s);
      }
    } else sbuf_addc(b,*s);
  }
  if (b->len>=32768) flush_lines(f->io,b);
}

/* Never inspect a linked directory, including for -empty. */
static int entry_empty(FindCtx *f, const Entry *e) {
  if (entry_type(e)!='d') return entry_type(e)=='f' && !e->size;
  wchar_t mask[MAX_PATH*4];
  if (!sb_expand_path(sb_strfmt("%s/*",e->path),mask,MAX_PATH*4)) return 0;
  WIN32_FIND_DATAW fd;
  HANDLE h=FindFirstFileW(mask,&fd);
  if (h==INVALID_HANDLE_VALUE) {
    if (GetLastError()==ERROR_FILE_NOT_FOUND) return 1;
    f->status=1;
    return 0;
  }
  int empty=1;
  do {
    if (wcscmp(fd.cFileName,L".") && wcscmp(fd.cFileName,L"..")) { empty=0; break; }
  } while (FindNextFileW(h,&fd));
  FindClose(h);
  return empty;
}

static int find_invoke(FindCtx *f, FindPred *p) {
  flush_lines(f->io,&f->output);
  int code=0;
  int rc=tool_invoke(f->sh,f->io,"find",p->args,p->exec_argc+p->used,&code);
  p->used=0;
  p->bytes=p->overhead;
  if (rc==124) f->status=124;
  else if (rc || (p->batch && code)) f->status=1;
  return !rc && !code;
}

static void find_finish(FindCtx *f, FindPred *p) {
  if (!p || f->status==124) return;
  if (p->used) find_invoke(f,p);
  find_finish(f,p->l);
  find_finish(f,p->r);
}

static int find_run_exec(FindCtx *f, FindPred *p, const char *path) {
  if (!p->batch) {
    for (int i=0;i<p->exec_argc;i++) p->args[i]=tool_replace(p->exec_argv[i],"{}",path);
    int ok=find_invoke(f,p);
    for (int i=0;i<p->exec_argc;i++) free(p->args[i]);
    return ok;
  }
  size_t cost=tool_arg_cost(path);
  if (p->used && p->bytes+cost>TOOL_ARG_BYTES) find_invoke(f,p);
  if (f->status==124) return 0;
  if (p->exec_argc+p->used==p->capacity) {
    int cap=p->capacity*2;
    char **next=sb_alloc(sizeof(char *)*(size_t)(cap+1));
    memcpy(next,p->args,sizeof(char *)*(size_t)p->capacity);
    p->args=next;
    p->capacity=cap;
  }
  p->args[p->exec_argc+p->used++]=(char *)path;
  p->bytes+=cost;
  return 1;
}

static int find_eval(FindCtx *f, FindPred *p, Entry *entry) {
  const char *path=entry->path;
  if (f->status==124 || p == NULL) return 0;
  switch (p->kind) {
    case FP_NAME:
    case FP_INAME: {
      return sb_glob_match(p->pat, sb_base_name(path), p->kind == FP_INAME);
    }
    case FP_PATH:
    case FP_IPATH: {
      return sb_glob_match(p->pat, path, p->kind == FP_IPATH);
    }
    case FP_TYPE: return entry_type(entry)==p->type;
    case FP_PRUNE: entry->prune=1; return 1;
    case FP_EMPTY: return entry_empty(f,entry);
    case FP_SIZE: {
      unsigned long long n=entry->size/p->unit+(entry->size%p->unit!=0);
      return p->type=='+' ? n>p->size : p->type=='-' ? n<p->size : n==p->size;
    }
    case FP_TRUE: return 1;
    case FP_FALSE: return 0;
    case FP_PRINT: case FP_PRINT0: case FP_PRINTF:
      format_entry(f,entry,p->kind==FP_PRINT ? "%p\\n" : p->kind==FP_PRINT0 ? "%p\\0" : p->pat);
      return 1;
    case FP_DELETE: {
      DWORD a;
      wchar_t target[MAX_PATH*4];
      if (!strcmp(path,".")) return 1;
      if (attrs_of(path,&a) && sb_expand_path(path,target,MAX_PATH*4) &&
          ((a & FILE_ATTRIBUTE_DIRECTORY) ? (removal_target(path) && RemoveDirectoryW(target)) : DeleteFileW(target))) return 1;
      io_eprintf(f->io,"find: cannot delete '%s'\n",path);
      f->status = 1;
      return 0;
    }
    case FP_EXEC: return find_run_exec(f,p,path);
    case FP_NOT: return !find_eval(f,p->l,entry);
    case FP_AND: return find_eval(f,p->l,entry) && find_eval(f,p->r,entry);
    case FP_OR: return find_eval(f,p->l,entry) || find_eval(f,p->r,entry);
  }
  return 0;
}

/* FindNextFile already returned attributes and size. Reuse them for type,
 * format and size predicates. Deletion still rechecks the live target. */
static void find_walk(FindCtx *f, FindPred *expr, Entry *e) {
  int eval=e->depth>=f->mindepth;
  if (eval && !f->depth_first) find_eval(f,expr,e);
  if (f->status!=124 && !e->prune && entry_type(e)=='d' && (f->maxdepth<0 || e->depth<f->maxdepth)) {
    const char *sep=strchr("/\\",e->path[strlen(e->path)-1]) ? "" : "/";
    wchar_t mask[MAX_PATH*4];
    WIN32_FIND_DATAW fd;
    HANDLE h=INVALID_HANDLE_VALUE;
    if (sb_expand_path(sb_strfmt("%s%s*",e->path,sep),mask,MAX_PATH*4))
      h=FindFirstFileW(mask,&fd);
    if (h!=INVALID_HANDLE_VALUE) {
      do {
        if (!wcscmp(fd.cFileName,L".") || !wcscmp(fd.cFileName,L"..")) continue;
        Entry child={sb_strfmt("%s%s%s",e->path,sep,sb_utf8(fd.cFileName)),e->depth+1,0,
                     fd.dwFileAttributes,((unsigned long long)fd.nFileSizeHigh<<32)|fd.nFileSizeLow};
        find_walk(f,expr,&child);
        if (f->status==124 || sb_expired(f->sh)) { f->status=124; break; }
      } while (FindNextFileW(h,&fd));
      FindClose(h);
    } else if (GetLastError()!=ERROR_FILE_NOT_FOUND) {
      io_eprintf(f->io,"find: cannot enumerate '%s'\n",e->path);
      f->status=1;
    }
  }
  if (sb_expired(f->sh)) f->status=124;
  if (eval && f->depth_first && f->status!=124) find_eval(f,expr,e);
}

int u_find(Shell *sh, char **argv, int argc, IO *io) {
  FindCtx f;
  memset(&f, 0, sizeof(f));
  f.maxdepth = -1;
  f.io = io;
  f.sh = sh;
  const char **paths=sb_alloc(sizeof(char *)*(size_t)(argc+1));
  int npaths = 0;
  int i = 1;
  while (i < argc && argv[i][0] != '-' && strcmp(argv[i],"!") && strcmp(argv[i],"(")) {
    if (!*argv[i]) return 2;
    paths[npaths++] = argv[i++];
  }
  if (npaths == 0) paths[npaths++] = ".";
  FindPred *expr = NULL;
  if (i < argc) {
    expr = find_parse_or(argv,argc,&i,&f);
    if (f.err || i != argc || !expr) { io_ewrites(io,"find: invalid or unsupported expression\n"); return 2; }
  }
  if (expr == NULL) {
    expr = fp_new(FP_PRINT);
  } else if (!find_has_action(expr)) {
    FindPred *n = fp_new(FP_AND);
    n->l = expr;
    n->r = fp_new(FP_PRINT);
    expr = n;
  }

  if (f.depth_first && !f.explicit_depth && f.has_prune) {
    io_ewrites(io,"find: -delete implies -depth and prevents -prune\n");
    return 1;
  }
  for (int k=0;k<npaths && f.status!=124;k++) {
    wchar_t path[MAX_PATH*4];
    WIN32_FILE_ATTRIBUTE_DATA data;
    f.root=paths[k];
    if (!sb_expand_path(f.root,path,MAX_PATH*4) ||
        !GetFileAttributesExW(path,GetFileExInfoStandard,&data)) {
      io_eprintf(io,"find: '%s': No such file or directory\n",f.root);
      f.status=1;
      continue;
    }
    Entry e={f.root,0,0,data.dwFileAttributes,((unsigned long long)data.nFileSizeHigh<<32)|data.nFileSizeLow};
    find_walk(&f,expr,&e);
  }
  find_finish(&f,expr);
  flush_lines(io,&f.output);
  free(f.output.p);
  return f.status;
}

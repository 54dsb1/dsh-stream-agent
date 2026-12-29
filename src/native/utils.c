#include "tools.h"
#include <string.h>
#include <stdio.h>
#include <errno.h>
#include <stdlib.h>
#include <wchar.h>

/* DSH classifies access denials separately from ordinary command failures. */
static const char *file_error(const char *fallback) {
  return GetLastError() == ERROR_ACCESS_DENIED ? "Permission denied" : fallback;
}

int attrs_of(const char *path, DWORD *out) {
  wchar_t wpath[MAX_PATH * 4];
  if (!sb_expand_path(path, wpath, MAX_PATH * 4)) return 0;
  DWORD a = GetFileAttributesW(wpath);
  if (a == INVALID_FILE_ATTRIBUTES) return 0;
  *out = a;
  return 1;
}

static int wstat_of(const char *path, WIN32_FIND_DATAW *fd) {
  wchar_t wpath[MAX_PATH * 4];
  if (!sb_expand_path(path, wpath, MAX_PATH * 4)) return 0;
  HANDLE h = FindFirstFileW(wpath, fd);
  if (h == INVALID_HANDLE_VALUE) return 0;
  FindClose(h);
  return 1;
}

static int copy_file(const char *src, const char *dst, int noclobber) {
  wchar_t wsrc[MAX_PATH * 4], wdst[MAX_PATH * 4];
  if (!sb_expand_path(src, wsrc, MAX_PATH * 4) || !sb_expand_path(dst, wdst, MAX_PATH * 4)) return 0;
  HANDLE in = CreateFileW(wsrc, GENERIC_READ, FILE_SHARE_READ | FILE_SHARE_WRITE, NULL,
                          OPEN_EXISTING, FILE_ATTRIBUTE_NORMAL, NULL);
  if (in == INVALID_HANDLE_VALUE) return 0;
  HANDLE out = CreateFileW(wdst, GENERIC_WRITE, 0, NULL, noclobber ? CREATE_NEW : CREATE_ALWAYS, FILE_ATTRIBUTE_NORMAL, NULL);
  if (out == INVALID_HANDLE_VALUE) {
    DWORD cause = GetLastError();
    CloseHandle(in);
    SetLastError(cause);
    return noclobber && cause == ERROR_FILE_EXISTS;
  }
  char buf[65536];
  int ok = 1;
  for (;;) {
    DWORD got = 0, wrote = 0;
    if (!ReadFile(in, buf, sizeof(buf), &got, NULL)) { ok = 0; break; }
    if (got == 0) break;
    if (!WriteFile(out, buf, got, &wrote, NULL) || wrote != got) { ok = 0; break; }
  }
  CloseHandle(in);
  CloseHandle(out);
  return ok;
}

static int mkdir_one(const char *path) {
  wchar_t wpath[MAX_PATH * 4];
  if (!sb_expand_path(path, wpath, MAX_PATH * 4)) return 0;
  if (CreateDirectoryW(wpath, NULL)) return 1;
  return GetLastError() == ERROR_ALREADY_EXISTS && sb_dir_exists(path);
}

static int mkdir_p(const char *path) {
  char *copy = sb_strdup(path);
  for (char *p = copy + 1; *p != 0; p++) {
    if (*p == '/' || *p == '\\') {
      char save = *p;
      *p = 0;
      if (!mkdir_one(copy)) { *p = save; }
      *p = save;
    }
  }
  return mkdir_one(copy);
}

static int same_or_below(const wchar_t *base, const wchar_t *path) {
  size_t n = wcslen(base);
  while (n && base[n-1] == L'\\') n--;
  return n && !_wcsnicmp(base, path, n) && (!path[n] || path[n] == L'\\');
}

/* Empty input, roots and the active working directory (including parents)
 * are never recursive removal targets. Resolve . and .. before comparing. */
int removal_target(const char *path) {
  wchar_t raw[MAX_PATH*4], full[MAX_PATH*4], cwd[MAX_PATH*4], volume[MAX_PATH*4];
  if (!path || !*path || !sb_expand_path(path, raw, MAX_PATH*4)) return 0;
  DWORD n = GetFullPathNameW(raw, MAX_PATH*4, full, NULL);
  DWORD c = GetCurrentDirectoryW(MAX_PATH*4, cwd);
  if (!n || n >= MAX_PATH*4 || !c || c >= MAX_PATH*4 || same_or_below(full,cwd)) return 0;
  if (!GetVolumePathNameW(full,volume,MAX_PATH*4) || same_or_below(full,volume)) return 0;
  size_t len = strlen(path);
  while (len && (path[len-1]=='/' || path[len-1]=='\\')) len--;
  const char *last = sb_base_name(sb_strndup(path,len));
  return *last && strcmp(last,".") && strcmp(last,"..");
}

static int copy_target(const char *src, const char *dst) {
  wchar_t raw[MAX_PATH*4], source[MAX_PATH*4], dest[MAX_PATH*4];
  if (!*src || !*dst || !sb_expand_path(src,raw,MAX_PATH*4)) return 0;
  DWORD n = GetFullPathNameW(raw,MAX_PATH*4,source,NULL);
  if (!n || n >= MAX_PATH*4 || !sb_expand_path(dst,raw,MAX_PATH*4)) return 0;
  n = GetFullPathNameW(raw,MAX_PATH*4,dest,NULL);
  return n && n < MAX_PATH*4 && !same_or_below(source,dest);
}

static int remove_tree(const char *path) {
  DWORD a = 0;
  if (!attrs_of(path, &a)) return 0;
  if ((a & FILE_ATTRIBUTE_DIRECTORY) && (a & FILE_ATTRIBUTE_REPARSE_POINT)) {
    wchar_t link[MAX_PATH*4];
    return sb_expand_path(path,link,MAX_PATH*4) && RemoveDirectoryW(link);
  }
  if ((a & FILE_ATTRIBUTE_DIRECTORY) == 0) {
    wchar_t wpath[MAX_PATH * 4];
    if (!sb_expand_path(path, wpath, MAX_PATH * 4)) return 0;
    return DeleteFileW(wpath) != 0;
  }
  wchar_t wpath[MAX_PATH * 4];
  if (!sb_expand_path(path, wpath, MAX_PATH * 4)) return 0;
  wchar_t *mask=sb_wappend(wpath,L"\\*");
  WIN32_FIND_DATAW fd;
  HANDLE h = FindFirstFileW(mask, &fd);
  if (h != INVALID_HANDLE_VALUE) {
    do {
      if (wcscmp(fd.cFileName, L".") == 0 || wcscmp(fd.cFileName, L"..") == 0) continue;
      char *name = sb_utf8(fd.cFileName);
      char *child = sb_strfmt("%s/%s", path, name);
      if (fd.dwFileAttributes & FILE_ATTRIBUTE_DIRECTORY) remove_tree(child);
      else {
        wchar_t wchild[MAX_PATH * 4];
        if (sb_expand_path(child, wchild, MAX_PATH * 4)) DeleteFileW(wchild);
      }
    } while (FindNextFileW(h, &fd));
    FindClose(h);
  }
  return RemoveDirectoryW(wpath) != 0;
}

static int copy_tree(const char *src, const char *dst, int noclobber) {
  DWORD a = 0;
  DWORD dest_attrs;
  if (!attrs_of(src, &a) || (a & FILE_ATTRIBUTE_REPARSE_POINT) ||
      (attrs_of(dst, &dest_attrs) && (dest_attrs & FILE_ATTRIBUTE_REPARSE_POINT))) return 0;
  if ((a & FILE_ATTRIBUTE_DIRECTORY) == 0) return copy_file(src, dst, noclobber);
  if (!mkdir_one(dst)) return 0;
  wchar_t wpath[MAX_PATH * 4];
  if (!sb_expand_path(src, wpath, MAX_PATH * 4)) return 0;
  wchar_t *mask=sb_wappend(wpath,L"\\*");
  WIN32_FIND_DATAW fd;
  HANDLE h = FindFirstFileW(mask, &fd);
  if (h == INVALID_HANDLE_VALUE) return GetLastError() == ERROR_FILE_NOT_FOUND;
  int ok = 1;
  do {
    if (wcscmp(fd.cFileName, L".") == 0 || wcscmp(fd.cFileName, L"..") == 0) continue;
    char *name = sb_utf8(fd.cFileName);
    char *cs = sb_strfmt("%s/%s", src, name);
    char *cd = sb_strfmt("%s/%s", dst, name);
    if (!copy_tree(cs, cd, noclobber)) ok = 0;
  } while (FindNextFileW(h, &fd));
  if (GetLastError() != ERROR_NO_MORE_FILES) ok = 0;
  FindClose(h);
  return ok;
}

static char *fmt_size(unsigned long long n, int human) {
  if (!human) return sb_strfmt("%llu", n);
  if (n < 1024) return sb_strfmt("%llu", n);
  const char *units[] = { "K", "M", "G", "T" };
  double v = (double)n;
  int u = -1;
  while (v >= 1024.0 && u < 3) { v /= 1024.0; u++; }
  return sb_strfmt("%.1f%s", v, units[u]);
}

/* ------------------------------------------------------------------- ls */

typedef struct { char *name; DWORD attrs; ULONGLONG size; FILETIME mt; } LsEnt;
typedef struct { LsEnt *v; int n, cap; } LsList;

static void ls_push(LsList *l, LsEnt e) {
  if (l->n + 1 >= l->cap) {
    int cap = l->cap == 0 ? 32 : l->cap * 2;
    LsEnt *next = (LsEnt *)sb_alloc(sizeof(LsEnt) * (size_t)cap);
    if (l->n > 0) memcpy(next, l->v, sizeof(LsEnt) * (size_t)l->n);
    l->v = next;
    l->cap = cap;
  }
  l->v[l->n++] = e;
}

static int g_ls_t, g_ls_S, g_ls_r;

static int ls_cmp(const void *a, const void *b) {
  const LsEnt *x = (const LsEnt *)a;
  const LsEnt *y = (const LsEnt *)b;
  int c;
  if (g_ls_t) {
    c = CompareFileTime(&x->mt, &y->mt);
    if (c == 0) c = strcmp(x->name, y->name);
  } else if (g_ls_S) {
    if (x->size < y->size) c = 1;
    else if (x->size > y->size) c = -1;
    else c = strcmp(x->name, y->name);
  } else {
    c = strcmp(x->name, y->name);
  }
  return g_ls_r ? -c : c;
}

static void ls_perm(DWORD a, char *buf) {
  int isdir = (a & FILE_ATTRIBUTE_DIRECTORY) != 0;
  int ro = (a & FILE_ATTRIBUTE_READONLY) != 0;
  buf[0] = isdir ? 'd' : '-';
  buf[1] = 'r';
  buf[2] = ro ? '-' : 'w';
  buf[3] = isdir ? 'x' : '-';
  buf[4] = 'r';
  buf[5] = '-';
  buf[6] = isdir ? 'x' : '-';
  buf[7] = 'r';
  buf[8] = isdir && !ro ? '-' : '-';
  buf[9] = isdir ? 'x' : '-';
  buf[10] = 0;
}

static void format_time(FILETIME ft, char *buf, size_t cap) {
  FILETIME local;
  SYSTEMTIME st;
  FileTimeToLocalFileTime(&ft, &local);
  FileTimeToSystemTime(&local, &st);
  snprintf(buf, cap, "%04d-%02d-%02d %02d:%02d", st.wYear, st.wMonth, st.wDay, st.wHour, st.wMinute);
}

static void ls_emit(IO *io, LsList *l, int show_all, int show_almost, int longfmt, int human, int one) {
  (void)show_all; (void)show_almost;
  qsort(l->v, (size_t)l->n, sizeof(LsEnt), ls_cmp);
  if (longfmt) {
    for (int i = 0; i < l->n; i++) {
      char perm[16], tbuf[32];
      ls_perm(l->v[i].attrs, perm);
      format_time(l->v[i].mt, tbuf, sizeof(tbuf));
      io_printf(io, "%s %10s %s %s\n", perm, fmt_size(l->v[i].size, human), tbuf, l->v[i].name);
    }
    return;
  }
  if (one) {
    for (int i = 0; i < l->n; i++) io_printf(io, "%s\n", l->v[i].name);
    return;
  }
  int width = 0;
  for (int i = 0; i < l->n; i++) {
    int w = (int)strlen(l->v[i].name) + 2;
    if (w > width) width = w;
  }
  if (width == 0) return;
  int cols = 80 / width;
  if (cols < 1) cols = 1;
  for (int i = 0; i < l->n; i++) {
    int last = (i % cols) == cols - 1 || i == l->n - 1;
    io_printf(io, "%s", l->v[i].name);
    if (last) io_writes(io, "\n");
    else {
      int pad = width - (int)strlen(l->v[i].name);
      for (int k = 0; k < pad; k++) io_writes(io, " ");
    }
  }
}

static int ls_dir(Shell *sh, IO *io, const char *path, int show_all, int show_almost, int longfmt,
                  int human, int one, int recurse, int depth) {
  (void)sh;
  wchar_t wpath[MAX_PATH * 4];
  if (!sb_expand_path(path, wpath, MAX_PATH * 4)) {
    io_eprintf(io, "ls: %s: no such directory\n", path);
    return 1;
  }
  wchar_t *mask=sb_wappend(wpath,L"\\*");
  WIN32_FIND_DATAW fd;
  HANDLE h = FindFirstFileW(mask, &fd);
  if (h == INVALID_HANDLE_VALUE) {
    io_eprintf(io, "ls: %s: no such directory\n", path);
    return 1;
  }
  LsList l;
  memset(&l, 0, sizeof(l));
  do {
    if (wcscmp(fd.cFileName, L".") == 0 || wcscmp(fd.cFileName, L"..") == 0) {
      if (!show_all) continue;
    }
    if (fd.cFileName[0] == L'.' && !show_all && !show_almost &&
        wcscmp(fd.cFileName, L".") != 0 && wcscmp(fd.cFileName, L"..") != 0) continue;
    LsEnt e;
    e.name = sb_utf8(fd.cFileName);
    e.attrs = fd.dwFileAttributes;
    e.size = ((ULONGLONG)fd.nFileSizeHigh << 32) | fd.nFileSizeLow;
    e.mt = fd.ftLastWriteTime;
    ls_push(&l, e);
  } while (FindNextFileW(h, &fd));
  FindClose(h);
  ls_emit(io, &l, show_all, show_almost, longfmt, human, one);
  if (recurse && depth < 32) {
    for (int i = 0; i < l.n; i++) {
      if ((l.v[i].attrs & FILE_ATTRIBUTE_DIRECTORY) && !(l.v[i].attrs & FILE_ATTRIBUTE_REPARSE_POINT) &&
          strcmp(l.v[i].name, ".") != 0 && strcmp(l.v[i].name, "..") != 0) {
        char *child = sb_strfmt("%s/%s", path, l.v[i].name);
        io_printf(io, "\n%s:\n", child);
        ls_dir(sh, io, child, show_all, show_almost, longfmt, human, one, recurse, depth + 1);
      }
    }
  }
  return 0;
}

static int u_ls(Shell *sh, char **argv, int argc, IO *io) {
  int show_all = 0, show_almost = 0, longfmt = 0, human = 0, one = 0, dirs = 0, recurse = 0;
  /* 同进程多次 ls 不能继承上一次 -r/-t/-S（旧实现是全局粘滞）。 */
  g_ls_r = 0; g_ls_t = 0; g_ls_S = 0;
  int i = 1;
  for (; i < argc; i++) {
    if (argv[i][0] != '-' || strcmp(argv[i], "-") == 0) break;
    if (strcmp(argv[i], "--") == 0) { i++; break; }
    for (const char *p = argv[i] + 1; *p != 0; p++) {
      switch (*p) {
        case 'a': show_all = 1; break;
        case 'A': show_almost = 1; break;
        case 'l': longfmt = 1; break;
        case 'h': human = 1; break;
        case '1': one = 1; break;
        case 'd': dirs = 1; break;
        case 'R': recurse = 1; break;
        case 't': g_ls_t = 1; break;
        case 'S': g_ls_S = 1; break;
        case 'r': g_ls_r = 1; break;
        default: break;
      }
    }
  }
  if (!io_is_console(io)) one = 1;
  int files = argc - i;
  if (files == 0) return ls_dir(sh, io, ".", show_all, show_almost, longfmt, human, one, recurse, 0);
  int any_dir = 0;
  for (int k = i; k < argc; k++) {
    DWORD a = 0;
    if (attrs_of(argv[k], &a) && (a & FILE_ATTRIBUTE_DIRECTORY) && !dirs) any_dir = 1;
  }
  int rc = 0;
  if (!any_dir) {
    LsList l;
    memset(&l, 0, sizeof(l));
    for (int k = i; k < argc; k++) {
      DWORD a = 0;
      if (!attrs_of(argv[k], &a)) {
        io_eprintf(io, "ls: cannot access '%s': No such file or directory\n", argv[k]);
        rc = 2;   /* GNU ls: 2 = command line operand problem */
        continue;
      }
      LsEnt e;
      e.name = sb_strdup(argv[k]);
      e.attrs = a;
      e.size = 0;
      WIN32_FIND_DATAW fd;
      if (wstat_of(argv[k], &fd)) {
        e.size = ((ULONGLONG)fd.nFileSizeHigh << 32) | fd.nFileSizeLow;
        e.mt = fd.ftLastWriteTime;
      }
      ls_push(&l, e);
    }
    if (l.n > 0) ls_emit(io, &l, show_all, show_almost, longfmt, human, one);
    return rc;
  }
  for (int k = i; k < argc; k++) {
    DWORD a = 0;
    if (!attrs_of(argv[k], &a)) {
      io_eprintf(io, "ls: %s: no such file or directory\n", argv[k]);
      rc = 1;
      continue;
    }
    int isdir = (a & FILE_ATTRIBUTE_DIRECTORY) != 0 && !dirs;
    if (files > 1) io_printf(io, "%s:\n", argv[k]);
    if (isdir) {
      if (ls_dir(sh, io, argv[k], show_all, show_almost, longfmt, human, one, recurse, 0) != 0) rc = 1;
    } else {
      io_printf(io, "%s\n", argv[k]);
    }
    if (files > 1 && k + 1 < argc) io_writes(io, "\n");
  }
  return rc;
}

/* ------------------------------------------------------------------ cat */

static int u_cat(Shell *sh, char **argv, int argc, IO *io) {
  (void)sh;
  int number = 0, number_nonblank = 0, squeeze = 0, show_ends = 0;
  int i = 1;
  for (; i < argc; i++) {
    if (argv[i][0] != '-' || strcmp(argv[i], "-") == 0) break;
    if (!strcmp(argv[i],"--")) { i++; break; }
    for (const char *p = argv[i] + 1; *p != 0; p++) {
      if (*p == 'n') number = 1;
      else if (*p == 'b') number_nonblank = 1;
      else if (*p == 's') squeeze = 1;
      else if (*p == 'E' || *p == 'A') show_ends = 1;
    }
  }
  int rc = 0;
  int implicit = i >= argc;
  int lineno = 0;
  int last_blank = 0;
  for (; i < argc || implicit; i++, implicit=0) {
    const char *path=implicit?"-":argv[i];
    LR r;
    if (!lr_open(&r,path,io)) {
      io_eprintf(io, "cat: %s: no such file\n", path);
      rc = 1;
      continue;
    }
    if (!number && !number_nonblank && !squeeze && !show_ends) {
      for (;;) {
        DWORD got;
        if (!read_chunk(r.h,r.buf,sizeof(r.buf),&got)) { rc=1; break; }
        if (!got) break;
        io_write(io,r.buf,got);
      }
      lr_close(&r);
      continue;
    }
    Sbuf line;
    sbuf_init(&line);
    while (lr_line(&r, &line)) {
      int blank = line.len == 0;
      if (squeeze && blank && last_blank) continue;
      last_blank = blank;
      if (number_nonblank ? !blank : number) {
        if (number_nonblank) lineno++;
        io_printf(io, "%6d\t", number_nonblank ? lineno : ++lineno);
      }
      io_write(io, line.p, line.len);
      if (r.newline==2) io_writes(io,"\r");
      if (show_ends && r.newline) io_writes(io, "$");
      if (r.newline) io_writes(io, "\n");
    }
    if (r.error) rc=1;
    free(line.p);
    lr_close(&r);
  }
  return rc;
}

/* ------------------------------------------------------------ head/tail */


/* Shared byte/line slicing. Preserve the input bytes and final newline.
 * Positive head and tail +N stream forwards. For ordinary files, find the
 * suffix by scanning backwards only as far as needed. */
static int slice_forward(LR *r, IO *io, int skip, int bytes, unsigned long long n) {
  while (n || skip) {
    DWORD got, want = sizeof(r->buf);
    if (bytes && !skip && n<want) want=(DWORD)n;
    if (!read_chunk(r->h,r->buf,want,&got)) return 1;
    if (!got) break;
    DWORD pos=0;
    if (bytes) {
      pos = n<got ? (DWORD)n : got;
      n-=pos;
    } else {
      while (n && pos<got) {
        char *lf=memchr(r->buf+pos,'\n',got-pos);
        if (!lf) { pos=got; break; }
        pos=(DWORD)(lf-r->buf)+1;
        n--;
      }
    }
    if (skip) io_write(io,r->buf+pos,got-pos);
    else {
      io_write(io,r->buf,pos);
      if (pos<got && !r->close_me && GetFileType(r->h)==FILE_TYPE_DISK) {
        LARGE_INTEGER back; back.QuadPart=(LONGLONG)pos-got;
        if (!SetFilePointerEx(r->h,back,NULL,FILE_CURRENT)) return 1;
      }
    }
  }
  return 0;
}

static int slice_suffix(LR *r, IO *io, int tail, int bytes, unsigned long long n) {
  LARGE_INTEGER start, end, at;
  at.QuadPart=0;
  if (GetFileType(r->h)==FILE_TYPE_DISK && SetFilePointerEx(r->h,at,&start,FILE_CURRENT)
      && GetFileSizeEx(r->h,&end) && start.QuadPart<=end.QuadPart) {
    at=end;
    if (bytes) {
      LONGLONG length=end.QuadPart-start.QuadPart;
      at.QuadPart -= n>(unsigned long long)length ? length : (LONGLONG)n;
    } else {
      while (n && at.QuadPart>start.QuadPart) {
        LONGLONG available=at.QuadPart-start.QuadPart;
        DWORD got, want=available>(LONGLONG)sizeof(r->buf) ? sizeof(r->buf) : (DWORD)available;
        at.QuadPart-=want;
        if (!SetFilePointerEx(r->h,at,NULL,FILE_BEGIN) ||
            !read_chunk(r->h,r->buf,want,&got) || got!=want) return 1;
        for (DWORD i=got; i>0; i--) {
          if (r->buf[i-1]=='\n' && at.QuadPart+i<end.QuadPart && !--n) {
            at.QuadPart+=i; break;
          }
        }
      }
    }
    if (!SetFilePointerEx(r->h,tail?at:start,NULL,FILE_BEGIN)) return 1;
    return slice_forward(r,io,0,1,tail?end.QuadPart-at.QuadPart:at.QuadPart-start.QuadPart);
  }
  /* A pipe cannot seek. Keep only the undecided suffix, compacting in
   * batches. A long final line may necessarily occupy more than one block. */
  Sbuf pending;
  sbuf_init(&pending);
  size_t begin=0, lines=0;
  int error=0;
  for (;;) {
    DWORD got;
    if (!read_chunk(r->h,r->buf,sizeof(r->buf),&got)) { error=1; break; }
    if (!got) break;
    if (begin && begin>=pending.len/2) {
      memmove(pending.p,pending.p+begin,pending.len-begin);
      pending.len-=begin; begin=0;
    }
    sbuf_add(&pending,r->buf,got);
    size_t old=begin;
    if (bytes || !n) {
      if (pending.len-begin>n) begin=pending.len-(size_t)n;
    } else {
      for (DWORD i=0;i<got;i++) if (r->buf[i]=='\n') lines++;
      size_t keep=n-(pending.p[pending.len-1]!='\n');
      while (lines>keep) {
        char *lf=memchr(pending.p+begin,'\n',pending.len-begin);
        begin=(size_t)(lf-pending.p)+1;
        lines--;
      }
    }
    if (!tail) io_write(io,pending.p+old,begin-old);
  }
  if (tail && pending.len>begin) io_write(io,pending.p+begin,pending.len-begin);
  free(pending.p);
  return error;
}

static int slice_files(char **argv,int argc,IO *io,int tail) {
  const char *tool=tail?"tail":"head";
  unsigned long long n=10;
  int bytes=0,mode=0,headers=-1,i=1;
  for (;i<argc && argv[i][0]=='-' && argv[i][1];i++) {
    const char *arg=argv[i]+1;
    if (!strcmp(arg,"-")) { i++; break; }
    if (!strcmp(arg,"q") || !strcmp(arg,"v")) { headers=*arg=='v'; continue; }
    bytes=*arg=='c';
    if (*arg=='c' || *arg=='n') {
      arg++;
      if (!*arg) arg=++i<argc?argv[i]:"";
    } else if (*arg<'0'||*arg>'9') goto invalid;
    mode=(*arg=='+')-(*arg=='-');
    if (mode) arg++;
    if (!*arg || strspn(arg,"0123456789")!=strlen(arg)) goto invalid;
    errno=0;
    n=strtoull(arg,NULL,10);
    if (errno==ERANGE) goto invalid;
  }
  int rc=0, files=argc-i, printed=0;
  if (headers<0) headers=files>1;
  for (int k=0;k<(files?files:1);k++) {
    const char *path=files?argv[i+k]:"-";
    LR r;
    if (!lr_open(&r,path,io)) { rc=need_file(io,tool,path); continue; }
    if (headers) io_printf(io,"%s==> %s <==\n",printed++?"\n":"",!strcmp(path,"-")?"standard input":path);
    int error = (tail ? mode>0 : mode>=0)
      ? slice_forward(&r,io,tail,bytes,tail&&n?n-1:n)
      : slice_suffix(&r,io,tail,bytes,n);
    if (error) { io_eprintf(io,"%s: %s: read error\n",tool,path); rc=1; }
    lr_close(&r);
  }
  return rc;
invalid:
  io_eprintf(io,"%s: invalid option or count\n",tool);
  return 1;
}

static int u_head(Shell *sh,char **argv,int argc,IO *io) {
  (void)sh; return slice_files(argv,argc,io,0);
}
static int u_tail(Shell *sh,char **argv,int argc,IO *io) {
  (void)sh; return slice_files(argv,argc,io,1);
}

/* ------------------------------------------------------------------- wc */
static int u_wc(Shell *sh, char **argv, int argc, IO *io) {
  (void)sh;
  int i=1,mask=0;
  for (;i<argc && argv[i][0]=='-' && argv[i][1];i++) {
    if (!strcmp(argv[i],"--")) { i++; break; }
    for (const char *p=argv[i]+1;*p;p++) {
      const char *opts="lwmc", *f=strchr(opts,*p);
      if (!f) { io_eprintf(io,"wc: invalid option: -%c\n",*p); return 1; }
      mask |= 1<<(f-opts);
    }
  }
  if (!mask) mask=11;
  int files=argc-i,rc=0;
  unsigned long long total[4]={0};
  for (int k=0;k<(files>1?files+1:1);k++) {
    int summary=files>1 && k==files;
    const char *path=summary?"total":files?argv[i+k]:"-";
    unsigned long long count[4]={0};
    if (!summary) {
      LR r;
      if (!lr_open(&r,path,io)) { rc=need_file(io,"wc",path); continue; }
      int inword=0;
      LARGE_INTEGER zero={0},from,end;
      if (mask==8 && GetFileType(r.h)==FILE_TYPE_DISK &&
          SetFilePointerEx(r.h,zero,&from,FILE_CURRENT) && GetFileSizeEx(r.h,&end)
          && from.QuadPart<=end.QuadPart && SetFilePointerEx(r.h,end,NULL,FILE_BEGIN)) {
        count[3]=end.QuadPart-from.QuadPart;
      } else for (;;) {
        DWORD got;
        if (!read_chunk(r.h,r.buf,sizeof(r.buf),&got)) { io_eprintf(io,"wc: %s: read error\n",path); rc=1; break; }
        if (!got) break;
        count[3]+=got;
        if (mask==8) continue;
        if (mask==1 || mask==9) {
          const char *p=r.buf, *end=p+got;
          while ((p=memchr(p,'\n',(size_t)(end-p))) != NULL) { count[0]++; p++; }
          continue;
        }
        for (DWORD j=0;j<got;j++) {
          unsigned char c=r.buf[j];
          count[0]+=c=='\n';
          if (mask&4) count[2]+=(c&0xc0)!=0x80;
          if (mask&2) {
            int space=c==' ' || (c>='\t' && c<='\r');
            count[1]+=!space && !inword;
            inword=!space;
          }
        }
      }
      lr_close(&r);
      for (int j=0;j<4;j++) total[j]+=count[j];
    }
    int first=1;
    for (int j=0;j<4;j++) if (mask&(1<<j)) {
      io_printf(io,first?"%llu":" %llu",summary?total[j]:count[j]);
      first=0;
    }
    if (files) io_printf(io," %s",path);
    io_writes(io,"\n");
  }
  return rc;
}

/* ------------------------------------------------------- mkdir/rm/cp/mv */

static int u_mkdir(Shell *sh, char **argv, int argc, IO *io) {
  (void)sh;
  int parents = 0, verbose = 0;
  int i = 1;
  for (; i < argc; i++) {
    if (argv[i][0] != '-') break;
    if (strcmp(argv[i], "--") == 0) { i++; break; }
    for (const char *p = argv[i] + 1; *p != 0; p++) {
      if (*p == 'p') parents = 1;
      else if (*p == 'v') verbose = 1;
    }
  }
  int rc = 0;
  for (; i < argc; i++) {
    int ok = parents ? mkdir_p(argv[i]) : mkdir_one(argv[i]);
    if (!ok) { io_eprintf(io, "mkdir: %s: %s\n", argv[i], file_error("cannot create directory")); rc = 1; }
    else if (verbose) io_printf(io, "mkdir: created directory '%s'\n", argv[i]);
  }
  return rc;
}

static int u_rmdir(Shell *sh, char **argv, int argc, IO *io) {
  (void)sh;
  int rc = 0;
  for (int i = 1; i < argc; i++) {
    if (argv[i][0] == '-') continue;
    wchar_t wpath[MAX_PATH * 4];
    if (!sb_expand_path(argv[i], wpath, MAX_PATH * 4) || !RemoveDirectoryW(wpath)) {
      io_eprintf(io, "rmdir: %s: %s\n", argv[i], file_error("cannot remove directory"));
      rc = 1;
    }
  }
  return rc;
}

static int u_rm(Shell *sh, char **argv, int argc, IO *io) {
  (void)sh;
  int recursive = 0, force = 0, verbose = 0;
  int i = 1;
  for (; i < argc; i++) {
    if (argv[i][0] != '-' || !argv[i][1]) break;
    if (strcmp(argv[i], "--") == 0) { i++; break; }
    for (const char *p = argv[i] + 1; *p != 0; p++) {
      if (*p == 'r' || *p == 'R') recursive = 1;
      else if (*p == 'f') force = 1;
      else if (*p == 'v') verbose = 1;
      else { io_eprintf(io, "rm: unsupported option -%c\n", *p); return 2; }
    }
  }
  if (i == argc && !force) { io_ewrites(io, "rm: missing operand\n"); return 2; }
  int rc = 0;
  for (; i < argc; i++) {
    DWORD a = 0;
    if (!attrs_of(argv[i], &a)) {
      if (!force) { io_eprintf(io, "rm: %s: no such file\n", argv[i]); rc = 1; }
      continue;
    }
    if ((a & FILE_ATTRIBUTE_DIRECTORY) && !recursive) {
      io_eprintf(io, "rm: %s: is a directory (use -r)\n", argv[i]);
      rc = 1;
      continue;
    }
    if (((a & FILE_ATTRIBUTE_DIRECTORY) && !removal_target(argv[i])) || !remove_tree(argv[i])) { io_eprintf(io, "rm: %s: cannot remove\n", argv[i]); rc = 1; }
    else if (verbose) io_printf(io, "removed '%s'\n", argv[i]);
  }
  return rc;
}

static int u_cp(Shell *sh, char **argv, int argc, IO *io) {
  (void)sh;
  int recursive = 0, noclobber = 0, verbose = 0;
  int i = 1;
  for (; i < argc; i++) {
    if (argv[i][0] != '-' || !argv[i][1]) break;
    if (strcmp(argv[i], "--") == 0) { i++; break; }
    for (const char *p = argv[i] + 1; *p != 0; p++) {
      if (*p == 'r' || *p == 'R' || *p == 'a') recursive = 1;
      else if (*p == 'f') noclobber = 0;
      else if (*p == 'n') noclobber = 1;
      else if (*p == 'v') verbose = 1;
      else { io_eprintf(io, "cp: unsupported option -%c\n", *p); return 2; }
    }
  }
  if (argc - i < 2) {
    io_ewrites(io, "cp: missing destination file operand\n");
    return 2;
  }
  const char *dst = argv[argc - 1];
  int isdir = sb_dir_exists(dst);
  if (!isdir && argc - i > 2) { io_ewrites(io, "cp: target must be a directory\n"); return 2; }
  int rc = 0;
  for (int k = i; k < argc - 1; k++) {
    if (!argv[k][0] || !dst[0]) { io_ewrites(io, "cp: empty path\n"); rc = 1; continue; }
    char *target = isdir ? sb_strfmt("%s/%s", dst, sb_base_name(argv[k])) : sb_strdup(dst);
    if (!copy_target(argv[k],target)) {
      io_ewrites(io,"cp: invalid target or source contains target\n"); rc = 1; continue;
    }
    DWORD a = 0;
    if (!attrs_of(argv[k], &a)) {
      io_eprintf(io, "cp: %s: no such file\n", argv[k]); rc = 1;
      continue;
    }
    DWORD ta;
    if (noclobber && attrs_of(target,&ta) && !(a & FILE_ATTRIBUTE_DIRECTORY)) continue;
    int ok;
    if (a & FILE_ATTRIBUTE_DIRECTORY) {
      if (!recursive) { io_eprintf(io, "cp: %s: is a directory (use -r)\n", argv[k]); rc = 1; continue; }
      ok = copy_tree(argv[k], target, noclobber);
    } else {
      ok = copy_file(argv[k], target, noclobber);
    }
    if (!ok) { io_eprintf(io, "cp: %s '%s' to '%s'\n", file_error("cannot copy"), argv[k], target); rc = 1; }
    else if (verbose) io_printf(io, "'%s' -> '%s'\n", argv[k], target);
  }
  return rc;
}

static int u_mv(Shell *sh, char **argv, int argc, IO *io) {
  (void)sh;
  int noclobber = 0, verbose = 0;
  int i = 1;
  for (; i < argc; i++) {
    if (argv[i][0] != '-' || !argv[i][1]) break;
    if (strcmp(argv[i], "--") == 0) { i++; break; }
    for (const char *p = argv[i] + 1; *p != 0; p++) {
      if (*p == 'f') noclobber = 0;
      else if (*p == 'n') noclobber = 1;
      else if (*p == 'v') verbose = 1;
      else { io_eprintf(io, "mv: unsupported option -%c\n", *p); return 2; }
    }
  }
  if (argc - i < 2) { io_ewrites(io, "mv: missing destination file operand\n"); return 2; }
  const char *dst = argv[argc - 1];
  int isdir = sb_dir_exists(dst);
  if (!isdir && argc - i > 2) { io_ewrites(io, "mv: target must be a directory\n"); return 2; }
  int rc = 0;
  for (int k = i; k < argc - 1; k++) {
    if (!argv[k][0] || !dst[0]) { io_ewrites(io, "mv: empty path\n"); rc = 1; continue; }
    char *target = isdir ? sb_strfmt("%s/%s", dst, sb_base_name(argv[k])) : sb_strdup(dst);
    if (!copy_target(argv[k],target)) {
      io_ewrites(io,"mv: invalid target or source contains target\n"); rc = 1; continue;
    }
    wchar_t wsrc[MAX_PATH * 4], wdst[MAX_PATH * 4];
    if (!sb_expand_path(argv[k], wsrc, MAX_PATH * 4) || !sb_expand_path(target, wdst, MAX_PATH * 4)) {
      rc = 1;
      continue;
    }
    if (noclobber && GetFileAttributesW(wsrc) != INVALID_FILE_ATTRIBUTES &&
        GetFileAttributesW(wdst) != INVALID_FILE_ATTRIBUTES) continue;
    if (!MoveFileExW(wsrc, wdst, MOVEFILE_COPY_ALLOWED | (noclobber ? 0 : MOVEFILE_REPLACE_EXISTING))) {
      io_eprintf(io, "mv: cannot move '%s' to '%s'\n", argv[k], target);
      rc = 1;
      continue;
    }
    if (verbose) io_printf(io, "'%s' -> '%s'\n", argv[k], target);
  }
  return rc;
}

static int u_touch(Shell *sh, char **argv, int argc, IO *io) {
  (void)sh;
  int rc = 0;
  for (int i = 1; i < argc; i++) {
    if (argv[i][0] == '-') continue;
    wchar_t wpath[MAX_PATH * 4];
    if (!sb_expand_path(argv[i], wpath, MAX_PATH * 4)) { rc = 1; continue; }
    HANDLE h = CreateFileW(wpath, FILE_WRITE_ATTRIBUTES, FILE_SHARE_READ | FILE_SHARE_WRITE, NULL,
                           OPEN_ALWAYS, FILE_ATTRIBUTE_NORMAL, NULL);
    if (h == INVALID_HANDLE_VALUE) {
      io_eprintf(io, "touch: %s: %s\n", argv[i], file_error("cannot create"));
      rc = 1;
      continue;
    }
    FILETIME ft;
    SYSTEMTIME st;
    GetSystemTime(&st);
    SystemTimeToFileTime(&st, &ft);
    if (!SetFileTime(h, NULL, NULL, &ft)) {
      io_eprintf(io, "touch: %s: %s\n", argv[i], file_error("cannot update timestamp"));
      rc = 1;
    }
    CloseHandle(h);
  }
  return rc;
}

/* ---------------------------------------------------- misc small tools */

static int u_basename(Shell *sh, char **argv, int argc, IO *io) {
  (void)sh;
  if (argc < 2) { io_ewrites(io, "basename: missing operand\n"); return 2; }
  const char *b = sb_base_name(argv[1]);
  char *name = sb_strdup(b);
  if (argc >= 3) {
    size_t n = strlen(name), m = strlen(argv[2]);
    if (n >= m && strcmp(name + n - m, argv[2]) == 0) name[n - m] = 0;
  }
  io_printf(io, "%s\n", name);
  return 0;
}

static int u_dirname(Shell *sh, char **argv, int argc, IO *io) {
  (void)sh;
  if (argc < 2) { io_ewrites(io, "dirname: missing operand\n"); return 2; }
  io_printf(io, "%s\n", sb_dir_name(argv[1]));
  return 0;
}

static int tee_write(HANDLE h, const char *data, DWORD len) {
  while (len) {
    DWORD wrote;
    if (!WriteFile(h, data, len, &wrote, NULL) || !wrote) return 0;
    data += wrote;
    len -= wrote;
  }
  return 1;
}

static int u_tee(Shell *sh, char **argv, int argc, IO *io) {
  int append = 0, rc = 0, i = 1;
  for (; i < argc && argv[i][0] == '-' && argv[i][1]; i++) {
    if (!strcmp(argv[i], "--")) { ++i; break; }
    if (!strcmp(argv[i], "--append")) { append = 1; continue; }
    if (!strcmp(argv[i], "--ignore-interrupts")) continue;
    if (strspn(argv[i]+1, "ai") != strlen(argv[i]+1)) {
      io_eprintf(io, "tee: invalid option: %s\n", argv[i]);
      return 1;
    }
    if (strchr(argv[i], 'a')) append = 1;
  }
  typedef struct { HANDLE h; int owned; const char *name; } Dest;
  Dest *dest = sb_alloc(sizeof(*dest) * (size_t)argc);
  dest[0] = (Dest){io->out ? io->out : GetStdHandle(STD_OUTPUT_HANDLE), 0, "stdout"};
  int n = 1;
  for (; i < argc; ++i) {
    HANDLE p = sb_output_pipe(sh, argv[i]);
    HANDLE h = p ? p : sb_open_write(argv[i], append, 0);
    if (h == INVALID_HANDLE_VALUE) {
      io_eprintf(io, "tee: %s: %s\n", argv[i], file_error("cannot open"));
      rc = 1;
    } else dest[n++] = (Dest){h, !p, argv[i]};
  }
  HANDLE in = io->in ? io->in : GetStdHandle(STD_INPUT_HANDLE);
  char data[SB_READ_CHUNK];
  for (;;) {
    DWORD got;
    if (!ReadFile(in, data, sizeof(data), &got, NULL)) {
      if (GetLastError() != ERROR_BROKEN_PIPE && GetLastError() != ERROR_HANDLE_EOF) rc = 1;
      break;
    }
    if (!got) break;
    for (int j = 0; j < n; ++j) {
      if (!dest[j].h || tee_write(dest[j].h, data, got)) continue;
      if (GetLastError() == ERROR_BROKEN_PIPE) { rc = 141; goto done; }
      io_eprintf(io, "tee: %s: write failed\n", dest[j].name);
      rc = 1;
      if (dest[j].owned) CloseHandle(dest[j].h);
      dest[j].h = NULL;
    }
  }
done:
  for (int j = 1; j < n; ++j) if (dest[j].h && dest[j].owned) CloseHandle(dest[j].h);
  return rc;
}

static int u_env(Shell *sh, char **argv, int argc, IO *io) {
  int i = 1;
  if (i >= argc) {
    for (int k = 0; k < sh->nvars; k++) {
      if (sh->vars[k].exported) io_printf(io, "%s=%s\n", sh->vars[k].name, sh->vars[k].value);
    }
    return 0;
  }
  while (i < argc && strchr(argv[i], '=') != NULL) {
    char *eq = strchr(argv[i], '=');
    char *name = sb_strndup(argv[i], (size_t)(eq - argv[i]));
    sb_var_set(sh, name, eq + 1, 1);
    i++;
  }
  if (i >= argc) return 0;
  DWORD pid = 0;
  if (sb_spawn(sh, argv + i, argc - i, io, NULL, &pid) != 0) return 127;
  int st = 127;
  if (sb_wait(sh, pid, &st) != 0) return 124;
  return st;
}

static int u_which(Shell *sh, char **argv, int argc, IO *io) {
  int rc = 0;
  for (int i = 1; i < argc; i++) {
    if (sb_builtin_p(sh, argv[i])) { io_printf(io, "%s: shell built-in\n", argv[i]); continue; }
    char *r = sb_resolve_command(sh, argv[i]);
    if (r == NULL) { io_eprintf(io, "which: no %s in PATH\n", argv[i]); rc = 1; }
    else io_printf(io, "%s\n", r);
  }
  return rc;
}

static int u_sleep(Shell *sh, char **argv, int argc, IO *io) {
  if (argc < 2) { io_ewrites(io, "sleep: missing operand"); return 2; }
  double total = 0;
  for (int i = 1; i < argc; i++) total += atof(argv[i]);
  if (total < 0) total = 0;
  double left = total;
  while (left > 0) {
    if (sb_expired(sh)) {
      sh->timed_out = 1;
      io_eprintf(io, "streambash: timed out; process tree killed");
      return 124;
    }
    DWORD chunk = left > 0.1 ? 100 : (DWORD)(left * 1000.0 + 0.5);
    if (chunk == 0) chunk = 1;
    Sleep(chunk);
    left -= (double)chunk / 1000.0;
  }
  return 0;
}

static int u_date(Shell *sh, char **argv, int argc, IO *io) {
  (void)sh;
  const char *fmt = "%a %b %e %H:%M:%S %Y";
  int utc = 0;
  for (int i = 1; i < argc; i++) {
    if (strcmp(argv[i], "-u") == 0) { utc = 1; continue; }
    if (argv[i][0] == '+') { fmt = argv[i] + 1; continue; }
  }
  SYSTEMTIME st;
  if (utc) GetSystemTime(&st); else GetLocalTime(&st);
  Sbuf out;
  sbuf_init(&out);
  static const char *days[] = { "Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat" };
  static const char *mons[] = { "Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec" };
  for (const char *p = fmt; *p != 0; p++) {
    if (*p != '%') { sbuf_addc(&out, *p); continue; }
    p++;
    switch (*p) {
      case 'Y': sbuf_addf(&out, "%04d", st.wYear); break;
      case 'y': sbuf_addf(&out, "%02d", st.wYear % 100); break;
      case 'm': sbuf_addf(&out, "%02d", st.wMonth); break;
      case 'd': sbuf_addf(&out, "%02d", st.wDay); break;
      case 'e': sbuf_addf(&out, "%2d", st.wDay); break;
      case 'H': sbuf_addf(&out, "%02d", st.wHour); break;
      case 'M': sbuf_addf(&out, "%02d", st.wMinute); break;
      case 'S': sbuf_addf(&out, "%02d", st.wSecond); break;
      case 'F': sbuf_addf(&out, "%04d-%02d-%02d", st.wYear, st.wMonth, st.wDay); break;
      case 'T': sbuf_addf(&out, "%02d:%02d:%02d", st.wHour, st.wMinute, st.wSecond); break;
      case 'a': sbuf_adds(&out, days[st.wDayOfWeek % 7]); break;
      case 'b': sbuf_adds(&out, mons[(st.wMonth + 11) % 12]); break;
      case 's': {
        FILETIME ft;
        SystemTimeToFileTime(&st, &ft);
        ULARGE_INTEGER u;
        u.LowPart = ft.dwLowDateTime;
        u.HighPart = ft.dwHighDateTime;
        sbuf_addf(&out, "%llu", (unsigned long long)(u.QuadPart / 10000000ULL - 11644473600ULL));
        break;
      }
      case '%': sbuf_addc(&out, '%'); break;
      default: sbuf_addc(&out, '%'); sbuf_addc(&out, *p); break;
    }
  }
  io_printf(io, "%s\n", out.p);
  return 0;
}

static int u_seq(Shell *sh, char **argv, int argc, IO *io) {
  (void)sh;
  const char *sep = "\n";
  int i = 1;
  if (i < argc && strcmp(argv[i], "-s") == 0 && i + 1 < argc) { sep = argv[i + 1]; i += 2; }
  double first = 1, inc = 1, last = 0;
  int n = argc - i;
  if (n <= 0) { io_ewrites(io, "seq: missing operand\n"); return 2; }
  if (n == 1) last = atof(argv[i]);
  else if (n == 2) { first = atof(argv[i]); last = atof(argv[i + 1]); }
  else { first = atof(argv[i]); inc = atof(argv[i + 1]); last = atof(argv[i + 2]); }
  if (inc == 0) return 1;
  int count = 0;
  for (double v = first; (inc > 0 ? v <= last + 1e-9 : v >= last - 1e-9) && count < 1000000; v += inc, count++) {
    if (count > 0) io_writes(io, sep);
    if (v == (long long)v) io_printf(io, "%lld", (long long)v);
    else io_printf(io, "%g", v);
  }
  if (count > 0) io_writes(io, "\n");
  return 0;
}

static unsigned long long dir_size(const char *path) {
  DWORD a = 0;
  if (!attrs_of(path, &a)) return 0;
  if ((a & FILE_ATTRIBUTE_DIRECTORY) == 0) {
    WIN32_FIND_DATAW fd;
    if (!wstat_of(path, &fd)) return 0;
    return ((unsigned long long)fd.nFileSizeHigh << 32) | fd.nFileSizeLow;
  }
  wchar_t wpath[MAX_PATH * 4];
  if (!sb_expand_path(path, wpath, MAX_PATH * 4)) return 0;
  wchar_t *mask=sb_wappend(wpath,L"\\*");
  WIN32_FIND_DATAW fd;
  HANDLE h = FindFirstFileW(mask, &fd);
  if (h == INVALID_HANDLE_VALUE) return 0;
  unsigned long long total = 0;
  do {
    if (wcscmp(fd.cFileName, L".") == 0 || wcscmp(fd.cFileName, L"..") == 0) continue;
    char *name = sb_utf8(fd.cFileName);
    char *child = sb_strfmt("%s/%s", path, name);
    total += dir_size(child);
  } while (FindNextFileW(h, &fd));
  FindClose(h);
  return total;
}

static int u_du(Shell *sh, char **argv, int argc, IO *io) {
  (void)sh;
  int human = 0, summary = 0;
  int i = 1;
  for (; i < argc && argv[i][0] == '-'; i++) {
    if (strchr(argv[i], 'h') != NULL) human = 1;
    if (strchr(argv[i], 's') != NULL) summary = 1;
  }
  if (i >= argc) { io_ewrites(io, "du: missing operand\n"); return 2; }
  for (; i < argc; i++) {
    unsigned long long total = dir_size(argv[i]);
    io_printf(io, "%s\t%s\n", fmt_size(total, human), argv[i]);
    (void)summary;
  }
  return 0;
}


static int u_ln(Shell *sh, char **argv, int argc, IO *io) {
  (void)sh;
  int sym = 0;
  int i = 1;
  for (; i < argc && argv[i][0] == '-'; i++) if (strchr(argv[i], 's') != NULL) sym = 1;
  if (argc - i < 2) { io_ewrites(io, "ln: missing operand\n"); return 2; }
  wchar_t wsrc[MAX_PATH * 4], wdst[MAX_PATH * 4];
  if (!sb_expand_path(argv[i], wsrc, MAX_PATH * 4) || !sb_expand_path(argv[i + 1], wdst, MAX_PATH * 4)) return 1;
  if (sym) {
    if (CreateSymbolicLinkW(wdst, wsrc, 0) != 0) return 0;
  }
  if (CreateHardLinkW(wdst, wsrc, NULL) != 0) return 0;
  if (copy_file(argv[i], argv[i + 1], 0)) return 0;
  io_eprintf(io, "ln: cannot link '%s' to '%s'\n", argv[i], argv[i + 1]);
  return 1;
}

static int u_chmod(Shell *sh, char **argv, int argc, IO *io) {
  (void)sh;
  int i = 1;
  while (i < argc && argv[i][0] == '-' && argv[i][1] != 0) i++;
  if (i + 1 >= argc) { io_ewrites(io, "chmod: missing operand\n"); return 2; }
  const char *mode = argv[i++];
  int ok = 0;
  int octal = 1;
  for (const char *p = mode; *p != 0; p++) {
    if (*p < '0' || *p > '7') { octal = 0; break; }
  }
  if (octal && mode[0] != 0 && strlen(mode) <= 4) ok = 1;
  if (!ok) {
    for (const char *p = mode; *p != 0; p++) {
      if (strchr("ugoa+-=rwxXst,", *p) == NULL) { ok = 0; break; }
      ok = 1;
    }
  }
  if (!ok) {
    io_eprintf(io, "chmod: invalid mode: '%s'\n", mode);
    return 1;
  }
  int rc = 0;
  for (; i < argc; i++) {
    DWORD a = 0;
    if (!attrs_of(argv[i], &a)) { io_eprintf(io, "chmod: %s: no such file\n", argv[i]); rc = 1; }
  }
  return rc;
}

static int u_stat(Shell *sh, char **argv, int argc, IO *io) {
  (void)sh;
  const char *fmt = NULL;
  int i = 1;
  for (; i < argc; i++) {
    if (strcmp(argv[i], "-c") == 0 && i + 1 < argc) { fmt = argv[++i]; continue; }
    if (strncmp(argv[i], "--format=", 9) == 0) { fmt = argv[i] + 9; continue; }
    if (argv[i][0] == '-') continue;
    break;
  }
  int rc = 0;
  for (; i < argc; i++) {
    WIN32_FIND_DATAW fd;
    if (!wstat_of(argv[i], &fd)) { io_eprintf(io, "stat: %s: no such file\n", argv[i]); rc = 1; continue; }
    unsigned long long size = ((unsigned long long)fd.nFileSizeHigh << 32) | fd.nFileSizeLow;
    if (fmt == NULL) {
      char tbuf[32];
      format_time(fd.ftLastWriteTime, tbuf, sizeof(tbuf));
      io_printf(io, "  File: %s\n  Size: %llu\nModify: %s\n", argv[i], size, tbuf);
      continue;
    }
    Sbuf out;
    sbuf_init(&out);
    for (const char *p = fmt; *p != 0; p++) {
      if (*p != '%') { sbuf_addc(&out, *p); continue; }
      p++;
      switch (*p) {
        case 's': sbuf_addf(&out, "%llu", size); break;
        case 'n': sbuf_adds(&out, argv[i]); break;
        case 'F': {
          DWORD a = 0;
          int isdir = attrs_of(argv[i], &a) && (a & FILE_ATTRIBUTE_DIRECTORY);
          sbuf_adds(&out, isdir ? "directory" : "regular file");
          break;
        }
        case 'a': {
          DWORD a = 0;
          int isdir = attrs_of(argv[i], &a) && (a & FILE_ATTRIBUTE_DIRECTORY);
          sbuf_adds(&out, isdir ? "755" : "644");
          break;
        }
        case 'Y': {
          ULARGE_INTEGER u;
          u.LowPart = fd.ftLastWriteTime.dwLowDateTime;
          u.HighPart = fd.ftLastWriteTime.dwHighDateTime;
          sbuf_addf(&out, "%llu", (unsigned long long)(u.QuadPart / 10000000ULL - 11644473600ULL));
          break;
        }
        case 'y': {
          char tbuf[32];
          format_time(fd.ftLastWriteTime, tbuf, sizeof(tbuf));
          sbuf_adds(&out, tbuf);
          break;
        }
        case '%': sbuf_addc(&out, '%'); break;
        default: sbuf_addc(&out, '%'); sbuf_addc(&out, *p); break;
      }
    }
    io_printf(io, "%s\n", out.p);
  }
  return rc;
}

/* ------------------------------------------------------------ dispatch */

typedef int (*UtilFn)(Shell *, char **, int, IO *);
typedef struct { const char *name; UtilFn fn; } Util;

static const Util UTILS[] = {
  { "ls", u_ls }, { "cat", u_cat }, { "head", u_head }, { "tail", u_tail },
  { "wc", u_wc }, { "grep", u_grep }, { "find", u_find }, { "mkdir", u_mkdir },
  { "rmdir", u_rmdir }, { "rm", u_rm }, { "cp", u_cp }, { "mv", u_mv },
  { "touch", u_touch }, { "sed", u_sed }, { "sort", u_sort }, { "uniq", u_uniq },
  { "cut", u_cut }, { "tr", u_tr }, { "basename", u_basename }, { "dirname", u_dirname },
  { "tee", u_tee }, { "env", u_env }, { "which", u_which }, { "sleep", u_sleep },
  { "date", u_date }, { "seq", u_seq }, { "du", u_du }, { "xargs", u_xargs }, { "od", u_od }, { "base64", u_base64 },
  { "ln", u_ln }, { "chmod", u_chmod }, { "stat", u_stat },
};

int sb_util_p(const char *name) {
  for (size_t i = 0; i < sizeof(UTILS) / sizeof(UTILS[0]); i++) {
    if (strcmp(UTILS[i].name, name) == 0) return 1;
  }
  return 0;
}

int sb_util_run(Shell *sh, const char *name, char **argv, int argc, IO *io) {
  for (size_t i = 0; i < sizeof(UTILS) / sizeof(UTILS[0]); i++) {
    if (strcmp(UTILS[i].name, name) == 0) return UTILS[i].fn(sh, argv, argc, io);
  }
  io_eprintf(io, "streambash: %s: command not found\n", name);
  return 127;
}

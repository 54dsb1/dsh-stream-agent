#include "sb.h"
#include <string.h>
#include <stdio.h>
#include <errno.h>
#include <stdlib.h>
#include <wchar.h>

/* ------------------------------------------------------------------------
 * Zero-dependency coreutils.  These are what makes the shell useful without
 * Git for Windows: ls/cat/grep/find/sed/... are implemented in-process, so a
 * builtins avoid launching external utility programs.
 * ------------------------------------------------------------------------ */

typedef struct { HANDLE h; int close_me; char buf[65536]; size_t pos, len; int eof, newline, error; } LR;

static int lr_open(LR *r, const char *path, IO *io) {
  memset(r, 0, sizeof(*r));
  if (path == NULL || strcmp(path, "-") == 0) {
    r->h = io != NULL && io->in != NULL ? io->in : GetStdHandle(STD_INPUT_HANDLE);
    r->close_me = 0;
    return 1;
  }
  wchar_t wpath[MAX_PATH * 4];
  if (!sb_expand_path(path, wpath, MAX_PATH * 4)) return 0;
  r->h = CreateFileW(wpath, GENERIC_READ, FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE,
                     NULL, OPEN_EXISTING, FILE_ATTRIBUTE_NORMAL, NULL);
  if (r->h == INVALID_HANDLE_VALUE) return 0;
  r->close_me = 1;
  return 1;
}

static void lr_close(LR *r) { if (r->close_me && r->h != NULL) CloseHandle(r->h); }

static int read_chunk(HANDLE h, char *buf, DWORD cap, DWORD *got);

static int lr_line(LR *r, Sbuf *out) {
  out->len = 0;
  if (out->p) out->p[0] = 0;
  r->newline = 0;
  for (;;) {
    if (r->pos == r->len) {
      DWORD got = 0;
      if (!r->eof && !read_chunk(r->h,r->buf,sizeof(r->buf),&got)) r->error=1;
      if (r->eof || !got) {
        r->eof = 1;
        return out->len != 0;
      }
      r->pos = 0; r->len = got;
    }
    const char *start = r->buf+r->pos;
    const char *lf = memchr(start,'\n',r->len-r->pos);
    size_t n = lf ? (size_t)(lf-start) : r->len-r->pos;
    sbuf_add(out,start,n);
    r->pos += n;
    if (lf) {
      r->pos++;
      r->newline = 1;
      if (out->len && out->p[out->len-1]=='\r') {
        out->p[--out->len] = 0;
        r->newline = 2;
      }
      return 1;
    }
  }
}

/* Batch plain output. Keep explicit lengths for empty fields and embedded NULs. */
static void flush_lines(IO *io, Sbuf *b) {
  if (b->len) io_write(io, b->p, b->len);
  b->len = 0;
}
static void end_line(IO *io, Sbuf *b) {
  sbuf_addc(b, '\n');
  if (b->len >= 32768) flush_lines(io, b);
}


static int attrs_of(const char *path, DWORD *out) {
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
  if (out == INVALID_HANDLE_VALUE) { int skip = noclobber && GetLastError() == ERROR_FILE_EXISTS; CloseHandle(in); return skip; }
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
static int removal_target(const char *path) {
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
  wchar_t mask[MAX_PATH * 4];
  swprintf(mask, MAX_PATH * 4, L"%ls\\*", wpath);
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
  wchar_t mask[MAX_PATH * 4];
  swprintf(mask, MAX_PATH * 4, L"%ls\\*", wpath);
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
  wchar_t mask[MAX_PATH * 4];
  swprintf(mask, MAX_PATH * 4, L"%ls\\*", wpath);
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
        io_eprintf(io, "ls: %s: no such file or directory\n", argv[k]);
        rc = 1;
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

static int need_file(IO *io, const char *tool, const char *path) {
  io_eprintf(io, "%s: %s: no such file\n", tool, path);
  return 1;
}

/* Shared byte/line slicing. Preserve the input bytes and final newline.
 * Positive head and tail +N stream forwards. For ordinary files, find the
 * suffix by scanning backwards only as far as needed. */
static int read_chunk(HANDLE h, char *buf, DWORD cap, DWORD *got) {
  if (ReadFile(h,buf,cap,got,NULL)) return 1;
  *got = 0;
  return GetLastError()==ERROR_BROKEN_PIPE || GetLastError()==ERROR_HANDLE_EOF;
}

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

/* ----------------------------------------------------------------- grep */

typedef struct {
  int n, i, v, l, c, q, w, H, h, F, o, bre, recurse, icase;
  const char *pats[256];
  size_t lengths[256];
  SbRegex *rx[256];
  int npats, full;
  long limit;
  IO *io;
  int status;
  int error;
  int files_seen;
   const char *filters[256];
   int include[256], count, default_accept;
} GrepCtx;

/* Last matching rule wins. An initial include makes unmatched files opt-in. */
static int grep_accept(GrepCtx *g, const char *path) {
   const char *base = sb_base_name(path);
   for (int i = g->count - 1; i >= 0; --i)
      if (sb_glob_match(g->filters[i], base, 0)) return g->include[i];
   return g->default_accept;
}

/* 把 BRE 翻译成现有 ERE 引擎可执行的模式（grep 默认 BRE）。 */
static char *bre_to_ere(const char *p) {
  Sbuf b;
  sbuf_init(&b);
  for (size_t i = 0; p[i] != 0; i++) {
    char c = p[i];
    if (c == '\\' && p[i + 1] != 0) {
      char n = p[i + 1];
      if (n == '|' || n == '(' || n == ')' || n == '{' || n == '}' || n == '+' || n == '?') {
        sbuf_addc(&b, n);
        i++;
        continue;
      }
      sbuf_addc(&b, c);
      sbuf_addc(&b, n);
      i++;
      continue;
    }
    if (c == '(' || c == ')' || c == '{' || c == '}' || c == '+' || c == '?' || c == '|') {
      sbuf_addc(&b, '\\');
    }
    sbuf_addc(&b, c);
  }
  return sbuf_take(&b);
}

/* All matching modes share the same selection logic, including -w and -o.
 * Keep literal searches out of the regex compiler. */
static int grep_span(GrepCtx *g, const char *line, size_t pos, size_t *so, size_t *eo) {
  int found = 0;
  for (int k=0; k<g->npats; k++) {
    size_t a=0,b=0;
    if (g->F) {
      const char *s = line+pos, *pat = g->pats[k];
      size_t m = g->lengths[k];
      if (g->full && pos) continue;
      for (;;) {
        if (!g->icase) s = strstr(s,pat);
        else while (*s && _strnicmp(s,pat,m)) s++;
        if (!s || (!*s && m)) break;
        a = (size_t)(s-line); b = a+m;
        if (g->full && (a || line[b])) break;
        if (!g->w || ((!a || !sb_word_byte(line[a-1])) && !sb_word_byte(line[b]))) goto matched;
        if (!*s) break;
        s++;
      }
      continue;
    }
    if (!sb_regex_find(g->rx[k],line,pos,g->w,g->full,so?&a:NULL,eo?&b:NULL)) continue;
matched:
    if (!so) return 1;
    if (!found || a < *so || (a == *so && b > *eo)) { *so=a; *eo=b; }
    found = 1;
  }
  return found;
}

static void grep_prefix(GrepCtx *g, const char *label, long lineno) {
  if (g->H || (!g->h && g->files_seen>1)) io_printf(g->io,"%s:",label);
  if (g->n && lineno) io_printf(g->io,"%ld:",lineno);
}

static void grep_file(GrepCtx *g, const char *path, const char *label) {
  LR r;
  if (!lr_open(&r, path, g->io)) {
    io_eprintf(g->io, "grep: %s: no such file\n", path);
    g->error = 1;
    return;
  }
  if (!label) label = "(standard input)";
  Sbuf line = {0}, out = {0};
  long lineno=0,hits=0;
  while ((g->limit<0 || hits<g->limit) && lr_line(&r,&line)) {
    lineno++;
    const char *s = line.p ? line.p : "";
    size_t a=0,b=0;
    int match = grep_span(g,s,0,g->o?&a:NULL,g->o?&b:NULL);
    if (match == g->v) continue;
    g->status=0;
    hits++;
    if (g->q) break;
    if (g->l) { io_printf(g->io,"%s\n",label); break; }
    if (g->c) continue;
    if (!g->o) {
      if (g->H || (!g->h && g->files_seen>1)) {
        sbuf_adds(&out,label);
        sbuf_addc(&out,':');
      }
      if (g->n) sbuf_addf(&out,"%ld:",lineno);
      sbuf_add(&out,s,line.len);
      end_line(g->io,&out);
    } else if (!g->v) {
      do {
        if (a==b) {
          if (!s[b]) break;
          b++;
        } else {
          grep_prefix(g,label,lineno);
          io_write(g->io,s+a,b-a);
          io_writes(g->io,"\n");
        }
      } while (grep_span(g,s,b,&a,&b));
    }
  }
  flush_lines(g->io,&out);
  free(out.p);
  if (g->c && !g->l && !g->q) {
    grep_prefix(g,label,0);
    io_printf(g->io,"%ld\n",hits);
  }
  if (r.error) g->error=1;
  if (!r.close_me && g->limit>=0 && hits==g->limit && r.pos<r.len && GetFileType(r.h)==FILE_TYPE_DISK) {
    LARGE_INTEGER back;
    back.QuadPart=(LONGLONG)r.pos-r.len;
    if (!SetFilePointerEx(r.h,back,NULL,FILE_CURRENT)) g->error=1;
  }
  free(line.p);
  lr_close(&r);
}

static void grep_walk(GrepCtx *g, const char *path, int depth) {
  if (depth > 32) return;
  DWORD a = 0;
  if (!attrs_of(path, &a) || (a & FILE_ATTRIBUTE_REPARSE_POINT)) return;
  if ((a & FILE_ATTRIBUTE_DIRECTORY) == 0) {
      if (!grep_accept(g, path)) return;
      g->files_seen++;
    grep_file(g, path, path);
    return;
  }
  wchar_t wpath[MAX_PATH * 4];
  if (!sb_expand_path(path, wpath, MAX_PATH * 4)) return;
  wchar_t mask[MAX_PATH * 4];
  swprintf(mask, MAX_PATH * 4, L"%ls\\*", wpath);
  WIN32_FIND_DATAW fd;
  HANDLE h = FindFirstFileW(mask, &fd);
  if (h == INVALID_HANDLE_VALUE) return;
  do {
    if (wcscmp(fd.cFileName, L".") == 0 || wcscmp(fd.cFileName, L"..") == 0) continue;
    char *name = sb_utf8(fd.cFileName);
    char *child = sb_strfmt("%s/%s", path, name);
    if (g->q && !g->status) break;
    if (fd.dwFileAttributes & FILE_ATTRIBUTE_DIRECTORY) grep_walk(g, child, depth + 1);
      else if (grep_accept(g, name)) { g->files_seen++; grep_file(g, child, child); }
  } while (FindNextFileW(h, &fd));
  FindClose(h);
}

static int u_grep(Shell *sh, char **argv, int argc, IO *io) {
  (void)sh;
  GrepCtx g;
  memset(&g, 0, sizeof(g));
  g.io = io;
  g.status = 1;
  g.bre = 1; /* grep 默认 BRE；-E/-F 关闭 */
  g.limit = -1;
  const char *files[256];
  int nfiles = 0;
   int options = 1;
   g.default_accept = 1;
  for (int i = 1; i < argc; i++) {
    const char *a = argv[i];
      if (options && !strcmp(a, "--")) { options = 0; continue; }
      if (options && !strncmp(a, "--", 2)) {
         int include = !strncmp(a, "--include", 9);
         if ((!include && strncmp(a, "--exclude", 9)) || (a[9] && a[9] != '=')) {
            io_eprintf(io, "grep: unsupported option: %s\n", a);
            return 2;
         }
         const char *glob = a[9] ? a + 10 : (++i < argc ? argv[i] : NULL);
         if (!glob || !*glob || g.count >= 256) {
            io_ewrites(io, "grep: missing glob or too many filters\n");
            return 2;
         }
         if (!g.count) g.default_accept = !include;
         g.filters[g.count] = glob;
         g.include[g.count++] = include;
         continue;
      }
      if (options && a[0] == '-' && a[1] != 0) {
      for (const char *p = a + 1; *p != 0; p++) {
        switch (*p) {
          case 'n': g.n = 1; break;
          case 'i': g.icase = 1; break;
          case 'v': g.v = 1; break;
          case 'l': g.l = 1; break;
          case 'c': g.c = 1; break;
          case 'q': g.q = 1; break;
          case 'w': g.w = 1; break;
          case 'H': g.H = 1; g.h = 0; break;
          case 'h': g.h = 1; g.H = 0; break;
          case 'o': g.o = 1; break;
          case 'F': g.F = 1; break;
          case 'E': g.F = 0; g.bre = 0; break;
          case 'G': g.F = 0; g.bre = 1; break;
          case 'r': case 'R': g.recurse = 1; break;
          case 'e': case 'm': {
            const char *v = p[1] ? p+1 : (++i < argc ? argv[i] : NULL);
            if (!v) { io_eprintf(io,"grep: -%c requires a value\n",*p); return 2; }
            if (*p == 'e') {
              if (g.npats==256) return 2;
              g.pats[g.npats++]=v;
            } else {
              if (!*v || strspn(v,"0123456789") != strlen(v)) return 2;
              g.limit=strtol(v,NULL,10);
            }
            goto next_arg;
          }
          case 'x': g.full=1; break;
          default: io_eprintf(io,"grep: unsupported option: -%c\n",*p); return 2;
        }
      }
next_arg:
      continue;
    }
    if (!g.npats) { g.pats[g.npats++]=a; continue; }
    if (nfiles==256) { io_ewrites(io,"grep: too many files\n"); return 2; }
    files[nfiles++] = a;
  }
  if (!g.npats) {
    io_ewrites(io,"grep: missing pattern\n");
    return 2;
  }
  /* Plain patterns need no regex machine. Keep escapes, metacharacters and
   * case folding on the regular path, including malformed regex diagnostics. */
  if (!g.F && !g.icase) {
    g.F = 1;
    for (int k=0; k<g.npats; k++)
      if (strpbrk(g.pats[k],"\\.^$*+?()[]{}|")) { g.F=0; break; }
  }
  if (g.F) for (int k=0; k<g.npats; k++) g.lengths[k]=strlen(g.pats[k]);
  if (!g.F) for (int k=0; k<g.npats; k++) {
    g.rx[k] = sb_regex_compile(g.bre ? bre_to_ere(g.pats[k]) : g.pats[k],g.icase);
    if (!g.rx[k]) { io_ewrites(io,"grep: invalid regular expression\n"); return 2; }
  }
  if (!nfiles) files[nfiles++] = g.recurse ? "." : "-";
  g.files_seen = nfiles;
  for (int i=0; i<nfiles && !(g.q && !g.status); i++) {
    if (!strcmp(files[i],"-")) { grep_file(&g,"-",NULL); continue; }
    DWORD a=0;
    if (attrs_of(files[i],&a) && (a & FILE_ATTRIBUTE_DIRECTORY) && g.recurse) {
      g.files_seen=2;
      grep_walk(&g,files[i],0);
    } else if (grep_accept(&g,files[i])) grep_file(&g,files[i],files[i]);
  }
  if (g.q && !g.status) return 0;
  return g.error ? 2 : g.status;
}

/* ----------------------------------------------------------------- find */

/* find 的谓词表达式。
 *
 * 之前的实现只认 -name/-type/-maxdepth 等少数谓词，遇到 -not/-path/-o 直接
 * 报 unsupported —— 这是刻意保守（避免 -delete 误删），但也意味着大量真实脚本
 * 无法运行。这里换成一张很小的表达式树：
 *   expr := and ('-o' and)*
 *   and  := unary (['-a'] unary)*        -- 相邻谓词即隐式 AND
 *   unary:= ('!' | '-not') unary | '(' expr ')' | primary
 * 动作（-print/-delete/-exec）在求值到且整条 AND 链为真时执行；没有动作时
 * 等价于追加 -print。maxdepth/mindepth 仍是全局选项（与 GNU find 一致）。 */
enum {
  FP_NAME, FP_INAME, FP_PATH, FP_IPATH, FP_TYPE, FP_TRUE, FP_FALSE,
  FP_PRINT, FP_DELETE, FP_EXEC, FP_AND, FP_OR, FP_NOT
};

typedef struct FindPred FindPred;
struct FindPred {
  int kind;
  char *pat;
  int type;
  char **exec_argv;
  int exec_argc;
  FindPred *l, *r;
};

typedef struct {
  int maxdepth, mindepth, depth_first;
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
  if (p->kind == FP_PRINT || p->kind == FP_DELETE || p->kind == FP_EXEC) return 1;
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
  if (!strcmp(a,"-depth")) { f->depth_first = 1; (*pi)++; return fp_new(FP_TRUE); }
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
    while (j < argc && strcmp(argv[j], ";") != 0 && strcmp(argv[j], "+") != 0) j++;
    if (j >= argc || j == start || !strcmp(a,"-execdir")) { f->err = 1; return NULL; }
    FindPred *p = fp_new(FP_EXEC);
    p->exec_argv = argv + start;
    p->exec_argc = j - start;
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

static void find_print(FindCtx *f, const char *path) {
  io_printf(f->io, "%s\n", path);
}

static int find_run_exec(FindCtx *f, FindPred *p, const char *path) {
  char **argv = (char **)sb_alloc(sizeof(char *) * (size_t)(p->exec_argc + 2));
  int n = 0;
  for (int i = 0; i < p->exec_argc; i++) {
    if (strcmp(p->exec_argv[i], "{}") == 0) argv[n++] = (char *)path;
    else argv[n++] = p->exec_argv[i];
  }
  argv[n] = NULL;
  DWORD pid = 0;
  if (sb_spawn(f->sh, argv, n, f->io, NULL, &pid) == 0) {
    int st = 0;
    sb_wait(f->sh, pid, &st);
    return st == 0;
  }
  f->status = 1;
  return 0;
}

static int find_eval(FindCtx *f, FindPred *p, const char *path, int depth) {
  (void)depth;
  if (p == NULL) return 0;
  switch (p->kind) {
    case FP_NAME:
    case FP_INAME: {
      char *pat = sb_strdup(p->pat);
      return sb_glob_match(pat, sb_base_name(path), p->kind == FP_INAME);
    }
    case FP_PATH:
    case FP_IPATH: {
      char *pat = sb_strdup(p->pat);
      return sb_glob_match(pat, path, p->kind == FP_IPATH);
    }
    case FP_TYPE: {
      DWORD a = 0;
      if (!attrs_of(path, &a)) return 0;
      int isdir = (a & FILE_ATTRIBUTE_DIRECTORY) != 0;
      if (a & FILE_ATTRIBUTE_REPARSE_POINT) return p->type == 'l';
      if (p->type == 'l') return 0;
      if (p->type == 'd') return isdir;
      if (p->type == 'f') return !isdir;
      return 1;
    }
    case FP_TRUE: return 1;
    case FP_FALSE: return 0;
    case FP_PRINT: find_print(f, path); return 1;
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
    case FP_EXEC: return find_run_exec(f, p, path);
    case FP_NOT: return !find_eval(f, p->l, path, depth);
    case FP_AND: {
      int a = find_eval(f, p->l, path, depth);
      if (!a) return 0; /* 短路：动作不在假分支上执行 */
      return find_eval(f, p->r, path, depth);
    }
    case FP_OR: {
      int a = find_eval(f, p->l, path, depth);
      if (a) return 1;
      return find_eval(f, p->r, path, depth);
    }
  }
  return 0;
}

static int find_walk(FindCtx *f, FindPred *expr, const char *path, int depth) {
  DWORD a = 0;
  if (!attrs_of(path, &a)) return 0;
  int isdir = (a & FILE_ATTRIBUTE_DIRECTORY) != 0;
  if (!f->depth_first && depth >= f->mindepth) find_eval(f, expr, path, depth);
  if (isdir && !(a & FILE_ATTRIBUTE_REPARSE_POINT) && (f->maxdepth < 0 || depth < f->maxdepth)) {
    wchar_t wpath[MAX_PATH * 4];
    if (sb_expand_path(path, wpath, MAX_PATH * 4)) {
      wchar_t mask[MAX_PATH * 4];
      swprintf(mask, MAX_PATH * 4, L"%ls\\*", wpath);
      WIN32_FIND_DATAW fd;
      HANDLE h = FindFirstFileW(mask, &fd);
      if (h != INVALID_HANDLE_VALUE) {
        do {
          if (wcscmp(fd.cFileName, L".") == 0 || wcscmp(fd.cFileName, L"..") == 0) continue;
          char *name = sb_utf8(fd.cFileName);
          char *child = sb_strfmt("%s/%s", path, name);
          find_walk(f, expr, child, depth + 1);
        } while (FindNextFileW(h, &fd));
        FindClose(h);
      }
    }
  }
  if (f->depth_first && depth >= f->mindepth) find_eval(f, expr, path, depth);
  return 1;
}

static int u_find(Shell *sh, char **argv, int argc, IO *io) {
  FindCtx f;
  memset(&f, 0, sizeof(f));
  f.maxdepth = -1;
  f.io = io;
  f.sh = sh;
  const char *paths[64];
  int npaths = 0;
  int i = 1;
  while (i < argc && argv[i][0] != '-' && strcmp(argv[i],"!") && strcmp(argv[i],"(")) {
    if (npaths == 64 || !*argv[i]) return 2;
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

  int rc = 0;
  for (int k = 0; k < npaths; k++) {
    DWORD a = 0;
    if (!attrs_of(paths[k], &a)) {
      io_eprintf(io, "find: '%s': No such file or directory\n", paths[k]);
      rc = 1;
      continue;
    }
    find_walk(&f, expr, paths[k], 0);
  }
  return rc != 0 ? rc : f.status;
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
    if (!ok) { io_eprintf(io, "mkdir: %s: cannot create directory\n", argv[i]); rc = 1; }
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
      io_eprintf(io, "rmdir: %s: cannot remove directory\n", argv[i]);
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
    if (!ok) { io_eprintf(io, "cp: cannot copy '%s' to '%s'\n", argv[k], target); rc = 1; }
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
      io_eprintf(io, "touch: %s: cannot create\n", argv[i]);
      rc = 1;
      continue;
    }
    FILETIME ft;
    SYSTEMTIME st;
    GetSystemTime(&st);
    SystemTimeToFileTime(&st, &ft);
    SetFileTime(h, NULL, NULL, &ft);
    CloseHandle(h);
  }
  return rc;
}

/* ------------------------------------------------------------------ sed */

/* sed: validate and compile every command before opening files for editing. */
typedef struct { int kind; long num; SbRegex *re; } SedAddr;
typedef struct {
  SedAddr from,to;
  char op;
  SbRegex *pattern;
  char *rep;
  int global, print, active;
} SedCmd;

static char *sed_part(const char **cursor, char delim, int replacement) {
  const char *p=*cursor;
  Sbuf out; sbuf_init(&out);
  while (*p && *p!=delim) {
    if (*p=='\\' && p[1]) {
      if (p[1]==delim && !(replacement && delim=='&')) p++;
      else {
        if (replacement && p[1]>='1' && p[1]<='9') { free(out.p); return NULL; }
        sbuf_addc(&out,*p++);
      }
    }
    sbuf_addc(&out,*p++);
  }
  if (!*p) { free(out.p); return NULL; }
  *cursor=p+1;
  return sbuf_take(&out);
}

static int sed_addr(const char **cursor,SedAddr *a) {
  const char *p=*cursor;
  while (*p==' ' || *p=='\t') p++;
  if (*p>='0' && *p<='9') {
    char *end;
    a->kind=1; a->num=strtol(p,&end,10); p=end;
    if (!a->num) return 0;
  } else if (*p=='$') { a->kind=2; p++; }
  else if (*p=='/') {
    p++;
    char *pat=sed_part(&p,'/',0);
    if (!pat || !*pat || !(a->re=sb_regex_compile(pat,0))) return 0;
    a->kind=3;
  }
  *cursor=p; return 1;
}

static int sed_compile(const char *p,SedCmd *cmds,int *count,int *last) {
  while (*p) {
    if (strchr(" ;\t\n\r",*p)) { p++; continue; }
    if (*count>=32) return 0;
    SedCmd *c=cmds+(*count)++;
    if (!sed_addr(&p,&c->from)) return 0;
    if (*p==',') {
      p++;
      if (!c->from.kind || !sed_addr(&p,&c->to) || !c->to.kind) return 0;
    }
    if (c->from.kind==2 || c->to.kind==2) *last=1;
    while (*p==' ' || *p=='\t') p++;
    if (!*p) return 0;
    c->op=*p++;
    if (c->op=='s') {
      if (!*p || *p=='\\' || *p=='\n') return 0;
      char d=*p++;
      char *pat=sed_part(&p,d,0);
      c->rep=sed_part(&p,d,1);
      if (!pat || !*pat || !c->rep) return 0;
      int icase=0;
      while (*p=='g' || *p=='p' || *p=='i' || *p=='I') {
        if (*p=='g') c->global=1;
        else if (*p=='p') c->print=1;
        else icase=1;
        p++;
      }
      c->pattern=sb_regex_compile(pat,icase);
      if (!c->pattern) return 0;
    } else if (c->op!='d' && c->op!='p' && c->op!='q') return 0;
    while (*p==' ' || *p=='\t' || *p=='\r') p++;
    if (*p && *p!=';' && *p!='\n') return 0;
  }
  return 1;
}

static int sed_hit(SedAddr *a, const char *s,long number,int last) {
  if (!a->kind) return 1;
  if (a->kind==1) return number==a->num;
  if (a->kind==2) return last;
  return sb_regex_find(a->re,s,0,0,0,NULL,NULL);
}

static int sed_change(SedCmd *c,Sbuf *line,Sbuf *out) {
  const char *s=line->p ? line->p : "";
  size_t pos=0,so,eo;
  int had=0,after_nonempty=0;
  out->len=0;
  if (out->p) out->p[0]=0;
  while (sb_regex_find(c->pattern,s,pos,0,0,&so,&eo)) {
    sbuf_add(out,s+pos,so-pos);
    if (!(after_nonempty && so==pos && eo==so)) {
      for (const char *r=c->rep;*r;r++) {
        if (*r=='&') sbuf_add(out,s+so,eo-so);
        else if (*r=='\\' && r[1]) {
          r++;
          sbuf_addc(out,*r=='n'?'\n':*r=='t'?'\t':*r);
        } else sbuf_addc(out,*r);
      }
      had=1;
    }
    pos=eo; after_nonempty=so!=eo;
    if (!c->global) break;
    if (so==eo) {
      if (!s[pos]) break;
      do { sbuf_addc(out,s[pos++]); } while (((unsigned char)s[pos]&0xc0)==0x80);
    }
  }
  if (had) {
    sbuf_adds(out,s+pos);
    Sbuf temp=*line; *line=*out; *out=temp;
  }
  return had;
}

/* Never truncate a target before a complete replacement is available. */
static int sed_commit(const char *path,Sbuf *data) {
  wchar_t target[MAX_PATH*4],temp[MAX_PATH*4];
  if (!sb_expand_path(path,target,MAX_PATH*4)) return 0;
  DWORD attr=GetFileAttributesW(target);
  if (attr==INVALID_FILE_ATTRIBUTES || (attr&(FILE_ATTRIBUTE_DIRECTORY|FILE_ATTRIBUTE_REPARSE_POINT|FILE_ATTRIBUTE_READONLY))) return 0;
  if (wcslen(target)+36>=MAX_PATH*4) return 0;
  swprintf(temp,MAX_PATH*4,L"%ls.sb-%lu-%lu.tmp",target,GetCurrentProcessId(),GetTickCount());
  HANDLE h=CreateFileW(temp,GENERIC_WRITE,0,NULL,CREATE_NEW,FILE_ATTRIBUTE_NORMAL,NULL);
  if (h==INVALID_HANDLE_VALUE) return 0;
  DWORD wrote=0;
  int ok=data->len<=MAXDWORD && WriteFile(h,data->p?data->p:"",(DWORD)data->len,&wrote,NULL) && wrote==data->len;
  if (!CloseHandle(h)) ok=0;
  if (ok && ReplaceFileW(target,temp,NULL,0,NULL,NULL)) return 1;
  DeleteFileW(temp);
  return 0;
}

static void sed_print(Sbuf *out, Sbuf *line, int newline) {
  if (out->len && out->p[out->len-1]!='\n') sbuf_addc(out,'\n');
  sbuf_add(out,line->p,line->len);
  if (newline==2) sbuf_addc(out,'\r');
  if (newline) sbuf_addc(out,'\n');
}

static int u_sed(Shell *sh,char **argv,int argc,IO *io) {
  (void)sh;
  SedCmd cmds[32]={0};
  const char *files[64];
  int quiet=0,inplace=0,nfiles=0,ncmd=0,last=0,options=1,script=0;
  for (int i=1;i<argc;i++) {
    const char *a=argv[i];
    if (options && !strcmp(a,"--")) { options=0; continue; }
    if (options && a[0]=='-' && a[1]) {
      if (!strcmp(a,"-n")) { quiet=1; continue; }
      if (!strcmp(a,"-i")) { inplace=1; continue; }
      if (!strcmp(a,"-E") || !strcmp(a,"-r")) continue;
      if (a[1]!='e') goto invalid;
      if (a[2]) a+=2;
      else if (++i<argc) a=argv[i];
      else goto invalid;
    } else if (script) {
      if (nfiles>=64 || (inplace && !strcmp(a,"-"))) goto invalid;
      files[nfiles++]=a; continue;
    }
    if (!sed_compile(a,cmds,&ncmd,&last)) goto invalid;
    script=1;
  }
  if (!script || !ncmd || (inplace && !nfiles)) goto invalid;
  if (!nfiles) files[nfiles++]="-";
  int rc=0,quit=0;
  for (int fi=0;fi<nfiles && !quit;fi++) {
    LR r;
    if (inplace && !strcmp(files[fi],"-")) goto invalid;
    if (!lr_open(&r,files[fi],io)) { need_file(io,"sed",files[fi]); rc=2; continue; }
    Sbuf line={0},look={0},tmp={0},out={0};
    long num=0;
    for (int ci=0;ci<ncmd;ci++) cmds[ci].active=0;
    int have=lr_line(&r,&line),bad=0;
    while (have && !quit) {
      int newline=r.newline,deleted=0;
      int more=last && lr_line(&r,&look);
      num++;
      if (line.len && memchr(line.p,0,line.len)) { bad=1; break; }
      for (int ci=0;ci<ncmd;ci++) {
        SedCmd *c=&cmds[ci];
        const char *s=line.p?line.p:"";
        int start=!c->active;
        if (start && !sed_hit(&c->from,s,num,!more)) continue;
        if (c->to.kind) {
          c->active=c->to.kind==1 ? num<c->to.num :
            (start && c->to.kind==3) || !sed_hit(&c->to,s,num,!more);
        }
        if (c->op=='d') { deleted=1; break; }
        if (c->op=='q') { quit=1; break; }
        if (c->op=='p' || (sed_change(c,&line,&tmp) && c->print)) {
          sed_print(&out,&line,newline);
        }
      }
      if (!quiet && !deleted) sed_print(&out,&line,newline);
      if (!inplace && out.len>=65536) { io_write(io,out.p,out.len); out.len=0; }
      if (quit) break;
      if (last) { Sbuf swap=line;line=look;look=swap;have=more; }
      else have=lr_line(&r,&line);
    }
    lr_close(&r);
    if (bad || r.error) { io_eprintf(io,"sed: %s: invalid text or read error\n",files[fi]); rc=2; }
    else if (inplace) {
      if (!sed_commit(files[fi],&out)) { io_eprintf(io,"sed: %s: cannot replace file\n",files[fi]); rc=2; }
    } else io_write(io,out.p,out.len);
    free(line.p); free(look.p); free(tmp.p); free(out.p);
  }
  return rc;
invalid:
  io_ewrites(io,"sed: invalid or unsupported script, option or input\n");
  return 2;
}

/* ---------------------------------------------------------- sort/uniq/cut */

typedef struct { char **v; int n, cap; } StrList;

static void sl_push(StrList *l, char *s) {
  if (l->n + 1 >= l->cap) {
    int cap = l->cap == 0 ? 32 : l->cap * 2;
    char **next = (char **)sb_alloc(sizeof(char *) * (size_t)cap);
    if (l->n > 0) memcpy(next, l->v, sizeof(char *) * (size_t)l->n);
    l->v = next;
    l->cap = cap;
  }
  l->v[l->n++] = s;
}

static int g_sort_num, g_sort_rev, g_sort_fold, g_sort_unique;

/* sort -n uses decimal prefixes, not floating point: no precision loss for IDs. */
static int decimal_cmp(const char *x, const char *y) {
  x+=strspn(x," \t"); y+=strspn(y," \t");
  int nx=*x=='-', ny=*y=='-';
  if (nx) x++; else if (*x=='+') x++;
  if (ny) y++; else if (*y=='+') y++;
  x+=strspn(x,"0"); y+=strspn(y,"0");
  size_t a=strspn(x,"0123456789"), b=strspn(y,"0123456789");
  int c=a!=b ? (a>b?1:-1) : memcmp(x,y,a);
  x+=a; y+=b;
  x=*x=='.'?x+1:""; y=*y=='.'?y+1:"";
  if (nx!=ny) {
    if (!a && !b && !strspn(x+strspn(x,"0"),"123456789") &&
                    !strspn(y+strspn(y,"0"),"123456789")) return 0;
    return nx?-1:1;
  }
  while (!c) {
    int dx=*x>='0' && *x<='9', dy=*y>='0' && *y<='9';
    if (!dx && !dy) break;
    c=(dx?*x++:'0')-(dy?*y++:'0');
  }
  return nx?-c:c;
}

static int sort_key(const char *x,const char *y) {
  if (g_sort_num) return decimal_cmp(x,y);
  return g_sort_fold ? _stricmp(x,y) : strcmp(x,y);
}

static int sort_cmp(const void *a, const void *b) {
  const char *x=*(const char *const *)a, *y=*(const char *const *)b;
  int c=sort_key(x,y);
  /* Stable first representative for -u. All rows belong to one allocation
   * sequence, but their addresses need not be ordered, so use a stable sort. */
  if (!c && !g_sort_unique) c=strcmp(x,y);
  return g_sort_rev?-c:c;
}

static int u_sort(Shell *sh, char **argv, int argc, IO *io) {
  (void)sh;
  int i=1;
  g_sort_unique=g_sort_num=g_sort_rev=g_sort_fold=0;
  for (;i<argc && argv[i][0]=='-' && argv[i][1];i++) {
    if (!strcmp(argv[i],"--")) { i++; break; }
    for (const char *p=argv[i]+1; *p; p++) {
      if (*p=='n') g_sort_num=1;
      else if (*p=='r') g_sort_rev=1;
      else if (*p=='u') g_sort_unique=1;
      else if (*p=='f') g_sort_fold=1;
      else { io_eprintf(io,"sort: unsupported option: -%c\n",*p); return 2; }
    }
  }
  StrList l={0};
  Sbuf line={0}, out={0};
  do {
    const char *path=i<argc?argv[i]:"-";
    LR r;
    if (!lr_open(&r,path,io)) { free(line.p); need_file(io,"sort",path); return 2; }
    while (lr_line(&r,&line)) sl_push(&l,sb_strdup(line.p?line.p:""));
    lr_close(&r);
    if (r.error) { free(line.p); return 2; }
  } while (++i<argc);
  free(line.p);
  if (l.n>1 && g_sort_unique && (g_sort_num || g_sort_fold)) {
    char **tmp=sb_alloc(sizeof(*tmp)*(size_t)l.n);
    for (int w=1;w<l.n;w*=2) {
      for (int left=0;left<l.n;left+=2*w) {
        int mid=left+w<l.n?left+w:l.n, end=mid+w<l.n?mid+w:l.n;
        int a=left,b=mid;
        for (int k=left;k<end;k++)
          tmp[k]=(b==end || (a<mid && sort_cmp(&l.v[a],&l.v[b])<=0))?l.v[a++]:l.v[b++];
      }
      char **swap=tmp;tmp=l.v;l.v=swap;
    }
  } else if (l.n>1) qsort(l.v,(size_t)l.n,sizeof(char *),sort_cmp);
  for (int k=0;k<l.n;k++) {
    if (g_sort_unique && k && !sort_key(l.v[k-1],l.v[k])) continue;
    sbuf_adds(&out,l.v[k]);
    end_line(io,&out);
  }
  flush_lines(io,&out);
  free(out.p);
  return 0;
}

static int u_uniq(Shell *sh, char **argv, int argc, IO *io) {
  (void)sh;
  int count=0, dup=0, unique=0, fold=0, i=1;
  for (;i<argc && argv[i][0]=='-' && argv[i][1];i++) {
    if (!strcmp(argv[i],"--")) { i++; break; }
    for (const char *p=argv[i]+1;*p;p++) {
      if (*p=='c') count=1;
      else if (*p=='d') dup=1;
      else if (*p=='u') unique=1;
      else if (*p=='i') fold=1;
      else { io_eprintf(io,"uniq: unsupported option: -%c\n",*p); return 1; }
    }
  }
  if (argc-i>1) { io_ewrites(io,"uniq: use redirection for output\n"); return 1; }
  LR r;
  const char *path=i<argc?argv[i]:"-";
  if (!lr_open(&r,path,io)) return need_file(io,"uniq",path);
  Sbuf line={0},prev={0},out={0};
  unsigned long long n=0;
  for (;;) {
    int more=lr_line(&r,&line);
    if (more && n && prev.len==line.len && (!line.len ||
        !(fold?_strnicmp(prev.p,line.p,line.len):memcmp(prev.p,line.p,line.len)))) { n++; continue; }
    if (n && (!dup || n>1) && (!unique || n==1)) {
      if (count) sbuf_addf(&out,"%7llu ",n);
      sbuf_add(&out,prev.p,prev.len);
      end_line(io,&out);
    }
    if (!more) break;
    Sbuf swap=prev;prev=line;line=swap;
    n=1;
  }
  flush_lines(io,&out);
  free(out.p);free(prev.p);free(line.p);
  lr_close(&r);
  return r.error?1:0;
}

typedef struct { size_t lo,hi; } FieldRange;
static int range_cmp(const void *a,const void *b) {
  size_t x=((const FieldRange*)a)->lo,y=((const FieldRange*)b)->lo;
  return (x>y)-(x<y);
}

/* Parse once per command, merge overlapping ranges, then walk each row once. */
static int cut_ranges(const char *s, FieldRange *ranges) {
  int n=0;
  for (;;) {
    size_t lo=1, hi;
    char *end;
    errno=0;
    if (*s!='-') {
      if (*s<'0' || *s>'9') return 0;
      lo=strtoull(s,&end,10); s=end;
      if (!lo || errno) return 0;
      hi=lo;
    } else if (s[1]<'0' || s[1]>'9') return 0;
    if (*s=='-') {
      s++; hi=(size_t)-1;
      if (*s>='0' && *s<='9') { hi=strtoull(s,&end,10); s=end; }
      if (errno || hi<lo) return 0;
    }
    ranges[n++]=(FieldRange){lo,hi};
    if (!*s) break;
    if (*s++!=',') return 0;
  }
  qsort(ranges,n,sizeof(*ranges),range_cmp);
  int k=0;
  for (int j=1;j<n;j++) {
    if (ranges[j].lo>ranges[k].hi) ranges[++k]=ranges[j];
    else if (ranges[j].hi>ranges[k].hi) ranges[k].hi=ranges[j].hi;
  }
  return k+1;
}

static int u_cut(Shell *sh, char **argv, int argc, IO *io) {
  (void)sh;
  const char *fields=NULL;
  char delim='\t';
  int i=1, skip=0, rc=0;
  for (;i<argc && argv[i][0]=='-' && argv[i][1];i++) {
    if (!strcmp(argv[i],"--")) { i++; break; }
    const char *p=argv[i]+1;
    while (*p=='s') { skip=1; p++; }
    if (!*p) continue;
    char flag=*p++;
    if (flag!='d' && flag!='f') goto invalid;
    if (!*p) { if (++i==argc) goto invalid; p=argv[i]; }
    if (flag=='d') { if (*p && p[1]) goto invalid; delim=*p; }
    else { if (fields) goto invalid; fields=p; }
  }
  if (!fields) goto invalid;
  size_t capacity=1;
  for (const char *p=fields;*p;p++) capacity+=*p==',';
  FieldRange *ranges=sb_alloc(sizeof(*ranges)*capacity);
  int n=cut_ranges(fields,ranges);
  if (!n) goto invalid;
  Sbuf line={0},out={0};
  do {
    LR r;
    const char *path=i<argc?argv[i]:"-";
    if (!lr_open(&r,path,io)) { rc=need_file(io,"cut",path); continue; }
    while (lr_line(&r,&line)) {
      const char *p=line.p?line.p:"", *end=p+line.len;
      const char *q=memchr(p,delim,line.len);
      if (!q) {
        if (skip) continue;
        sbuf_add(&out,p,line.len);
      } else {
        int k=0,emitted=0;
        for (size_t field=1;;field++) {
          if (field>=ranges[k].lo) {
            if (emitted) sbuf_addc(&out,delim);
            sbuf_add(&out,p,(size_t)((q?q:end)-p)); emitted=1;
          }
          if (!q || (field==ranges[k].hi && ++k==n)) break;
          p=q+1;
          q=memchr(p,delim,(size_t)(end-p));
        }
      }
      end_line(io,&out);
    }
    if (r.error) rc=1;
    lr_close(&r);
  } while (++i<argc);
  flush_lines(io,&out);
  free(line.p);free(out.p);
  return rc;
invalid:
  io_ewrites(io,"cut: invalid delimiter, option or field list\n");
  return 1;
}

static unsigned char tr_char(const char **pp) {
  const char *p = *pp;
  if (*p != '\\' || p[1] == 0) { *pp = p + 1; return (unsigned char)*p; }
  char e = p[1];
  *pp = p + 2;
  switch (e) {
    case 'n': return '\n';
    case 't': return '\t';
    case 'r': return '\r';
    case 'a': return '\a';
    case 'b': return '\b';
    case 'f': return '\f';
    case 'v': return '\v';
    case '\\': return '\\';
    default: return (unsigned char)e;
  }
}

static int expand_set(const char *set, unsigned char *out, int cap) {
  int n = 0;
  const char *p = set;
  while (*p != 0 && n < cap - 1) {
    unsigned char a = tr_char(&p);
    unsigned char z = a;
    if (*p == '-' && p[1] != 0) {
      p++;
      z = tr_char(&p);
    }
    if (z >= a) {
      for (unsigned v = a; v <= z && n < cap - 1; v++) out[n++] = (unsigned char)v;
    } else {
      for (unsigned v = a; v >= z && n < cap - 1 && v <= 255; v--) out[n++] = (unsigned char)v;
    }
  }
  out[n] = 0;
  return n;
}

static int u_tr(Shell *sh, char **argv, int argc, IO *io) {
  (void)sh;
  int del = 0, squeeze = 0, comp = 0;
  int i = 1;
  for (; i < argc && argv[i][0] == '-'; i++) {
    for (const char *p = argv[i] + 1; *p != 0; p++) {
      if (*p == 'd') del = 1;
      else if (*p == 's') squeeze = 1;
      else if (*p == 'c' || *p == 'C') comp = 1;
    }
  }
  if (i >= argc) { io_ewrites(io, "tr: missing operand"); return 2; }
  unsigned char set1[512], set2[512];
  int n1 = expand_set(argv[i], set1, (int)sizeof(set1));
  int n2 = i + 1 < argc ? expand_set(argv[i + 1], set2, (int)sizeof(set2)) : 0;
  int in_set[256];
  memset(in_set, 0, sizeof(in_set));
  for (int k = 0; k < n1; k++) in_set[set1[k]] = 1;
  int is_delete[256];
  for (int k = 0; k < 256; k++) is_delete[k] = comp ? !in_set[k] : in_set[k];
  unsigned char map[256];
  for (int k = 0; k < 256; k++) map[k] = (unsigned char)k;
  if (!del && n2 > 0) {
    for (int k = 0; k < 256; k++) {
      if (comp ? !in_set[k] : in_set[k]) map[k] = set2[n2 - 1];
    }
    if (!comp) {
      for (int k = 0; k < n1; k++) map[set1[k]] = set2[k < n2 ? k : n2 - 1];
    }
  }
  size_t len = 0;
  char *in = io_read_all(io, &len);
  Sbuf out;
  sbuf_init(&out);
  int last = -1;
  for (size_t k = 0; k < len; k++) {
    unsigned char c = (unsigned char)in[k];
    if (del && is_delete[c]) continue;
    unsigned char m = del ? c : map[c];
    if (squeeze && (int)m == last) continue;
    sbuf_addc(&out, (char)m);
    last = m;
  }
  io_write(io, out.p == NULL ? "" : out.p, out.len);
  free(out.p);
  return 0;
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

static int u_tee(Shell *sh, char **argv, int argc, IO *io) {
  (void)sh;
  int append = 0;
  int i = 1;
  for (; i < argc && argv[i][0] == '-'; i++) if (strchr(argv[i], 'a') != NULL) append = 1;
  size_t len = 0;
  char *data = io_read_all(io, &len);
  int rc=0;
  for (int k=i;k<argc;k++) if (!sb_write_file(argv[k],data,len,append)) {
    io_eprintf(io,"tee: %s: write failed\n",argv[k]);
    rc=1;
  }
  io_write(io,data,len);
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
  wchar_t mask[MAX_PATH * 4];
  swprintf(mask, MAX_PATH * 4, L"%ls\\*", wpath);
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

static int xargs_run(Shell *sh, char **argv, int argc, IO *io) {
  argv[argc] = NULL;
  DWORD pid = 0;
  if (sb_spawn(sh, argv, argc, io, NULL, &pid) != 0) return 127;
  int st = 0;
  sb_wait(sh, pid, &st);
  return st;
}

static int u_xargs(Shell *sh, char **argv, int argc, IO *io) {
  int maxn = 0;        /* 0 = 不按个数切批 */
  int zero = 0;        /* -0：NUL 分隔 */
  int run_empty = 1;   /* GNU 默认空输入也执行一次；-r 关闭 */
  const char *repl = NULL;
  int i = 1;
  while (i < argc && argv[i][0] == '-') {
    const char *a = argv[i];
    if (strcmp(a, "-0") == 0 || strcmp(a, "--null") == 0) { zero = 1; i++; continue; }
    if (strcmp(a, "-r") == 0 || strcmp(a, "--no-run-if-empty") == 0) { run_empty = 0; i++; continue; }
    if (a[1] == 'n') {
      const char *v = a[2] != 0 ? a + 2 : (i + 1 < argc ? argv[++i] : "1");
      maxn = (int)strtol(v, NULL, 10);
      i++;
      continue;
    }
    if (a[1] == 'I') {
      repl = a[2] != 0 ? a + 2 : (i + 1 < argc ? argv[++i] : "{}");
      i++;
      continue;
    }
    if (a[1] == 'd') { i += a[2] != 0 ? 1 : 2; continue; }
    break;
  }
  size_t len = 0;
  char *data = io_read_all(io, &len);
  char **base = argv + i;
  int basen = argc - i;
  if (basen <= 0) {
    static char *echo[] = { "echo", NULL };
    base = echo;
    basen = 1;
  }
  int rc = 0, ran = 0;
  int cap = basen + (maxn > 0 ? maxn : 4096) + 2;
  char **run = (char **)sb_alloc(sizeof(char *) * (size_t)cap);
  const char *p = data;
  char *pending[4096];
  int np = 0;
  while (p != NULL && (size_t)(p - data) < len) {
    const char *e;
    if (zero) {
      e = p;
      while ((size_t)(e - data) < len && *e != 0) e++;
    } else if (repl != NULL) {
      e = p;
      while ((size_t)(e - data) < len && *e != '\n') e++;
    } else {
      /* shell-like 词法：空白分隔，支持单/双引号与反斜杠。 */
      while ((size_t)(p - data) < len && (*p == ' ' || *p == '\t' || *p == '\n' || *p == '\r')) p++;
      if ((size_t)(p - data) >= len || *p == 0) break;
      char quote = 0;
      Sbuf tok;
      sbuf_init(&tok);
      while ((size_t)(p - data) < len && *p != 0) {
        char c = *p;
        if (quote == 0 && (c == ' ' || c == '\t' || c == '\n' || c == '\r')) break;
        if (quote == 0 && (c == '\'' || c == '"')) { quote = c; p++; continue; }
        if (quote == c) { quote = 0; p++; continue; }
        if (c == '\\' && quote != '\'' && (size_t)(p + 1 - data) < len) { p++; c = *p; }
        sbuf_addc(&tok, c);
        p++;
      }
      if (np < 4096) pending[np++] = sbuf_take(&tok);
      continue;
    }
    if (e == p) { p = ((size_t)(e - data) < len) ? e + 1 : NULL; continue; }
    if (np < 4096) pending[np++] = sb_strndup(p, (size_t)(e - p));
    p = ((size_t)(e - data) < len) ? e + 1 : NULL;
  }
  if (np == 0) {
    if (run_empty) {
      for (int k = 0; k < basen; k++) run[k] = base[k];
      rc = xargs_run(sh, run, basen, io);
      ran = 1;
    }
  } else if (repl != NULL) {
    for (int t = 0; t < np; t++) {
      int rn = 0;
      for (int k = 0; k < basen; k++) {
        char *a = base[k];
        const char *hit = strstr(a, repl);
        if (hit == NULL) { run[rn++] = a; continue; }
        Sbuf b;
        sbuf_init(&b);
        sbuf_add(&b, a, (size_t)(hit - a));
        sbuf_adds(&b, pending[t]);
        sbuf_adds(&b, hit + strlen(repl));
        run[rn++] = sbuf_take(&b);
      }
      rc = xargs_run(sh, run, rn, io);
      ran = 1;
    }
  } else {
    int per = maxn > 0 ? maxn : np;
    for (int t = 0; t < np; t += per) {
      int rn = 0;
      for (int k = 0; k < basen; k++) run[rn++] = base[k];
      for (int k = t; k < np && k < t + per; k++) run[rn++] = pending[k];
      rc = xargs_run(sh, run, rn, io);
      ran = 1;
    }
  }
  (void)ran;
  return rc;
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
  { "date", u_date }, { "seq", u_seq }, { "du", u_du }, { "xargs", u_xargs },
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

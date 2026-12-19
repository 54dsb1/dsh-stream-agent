#include "sb.h"
#include <string.h>
#include <stdio.h>
#include <stdlib.h>
#include <wchar.h>

/* ------------------------------------------------------------------------
 * Zero-dependency coreutils.  These are what makes the shell useful without
 * Git for Windows: ls/cat/grep/find/sed/... are implemented in-process, so a
 * command like `cat a | grep x` costs zero extra processes.
 * ------------------------------------------------------------------------ */

typedef struct { HANDLE h; int close_me; char buf[65536]; size_t pos, len; int eof; } LR;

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

static int lr_line(LR *r, Sbuf *out) {
  out->len = 0;
  if (out->p != NULL) out->p[0] = 0;
  int any = 0;
  for (;;) {
    if (r->pos >= r->len) {
      if (r->eof) break;
      DWORD got = 0;
      if (!ReadFile(r->h, r->buf, sizeof(r->buf), &got, NULL) || got == 0) { r->eof = 1; break; }
      r->pos = 0;
      r->len = got;
      continue;
    }
    any = 1;
    char c = r->buf[r->pos++];
    if (c == '\n') break;
    if (c != '\r') sbuf_addc(out, c);
  }
  return any;
}

static char *read_text(const char *path, IO *io, size_t *len) {
  LR r;
  if (!lr_open(&r, path, io)) return NULL;
  Sbuf b;
  sbuf_init(&b);
  char chunk[65536];
  for (;;) {
    DWORD got = 0;
    if (!ReadFile(r.h, chunk, sizeof(chunk), &got, NULL) || got == 0) break;
    sbuf_add(&b, chunk, got);
  }
  lr_close(&r);
  if (len != NULL) *len = b.len;
  return sbuf_take(&b);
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
    for (const char *p = argv[i] + 1; *p != 0; p++) {
      if (*p == 'n') number = 1;
      else if (*p == 'b') number_nonblank = 1;
      else if (*p == 's') squeeze = 1;
      else if (*p == 'E' || *p == 'A') show_ends = 1;
    }
  }
  int rc = 0;
  if (i >= argc) {
    LR r;
    if (!lr_open(&r, "-", io)) return 1;
    char chunk[65536];
    for (;;) {
      DWORD got = 0;
      if (!ReadFile(r.h, chunk, sizeof(chunk), &got, NULL) || got == 0) break;
      io_write(io, chunk, got);
    }
    return 0;
  }
  int lineno = 0;
  int last_blank = 0;
  for (; i < argc; i++) {
    LR r;
    if (!lr_open(&r, argv[i], io)) {
      io_eprintf(io, "cat: %s: no such file\n", argv[i]);
      rc = 1;
      continue;
    }
    if (!number && !number_nonblank && !squeeze && !show_ends) {
      char chunk[65536];
      for (;;) {
        DWORD got = 0;
        if (!ReadFile(r.h, chunk, sizeof(chunk), &got, NULL) || got == 0) break;
        io_write(io, chunk, got);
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
      if (show_ends) io_writes(io, "$");
      io_writes(io, "\n");
    }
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

/* count 参数：`-n 5` / `-n -1` / `-n +2`。mode: 0 绝对值, 1 plus, -1 负数。 */
static void parse_count_arg(const char *s, long *v, int *mode) {
  int m = 0;
  if (*s == '+') { m = 1; s++; }
  else if (*s == '-') { m = -1; s++; }
  *v = strtol(s, NULL, 10);
  *mode = m;
}

static int u_head(Shell *sh, char **argv, int argc, IO *io) {
  (void)sh;
  long n = 10, bytes = -1;
  int nmode = 0;
  int i = 1;
  for (; i < argc; i++) {
    if (argv[i][0] != '-' || argv[i][1] == 0) break;
    if (strcmp(argv[i], "-n") == 0 && i + 1 < argc) { parse_count_arg(argv[++i], &n, &nmode); continue; }
    if (strcmp(argv[i], "-c") == 0 && i + 1 < argc) { bytes = strtol(argv[++i], NULL, 10); continue; }
    if (argv[i][1] >= '0' && argv[i][1] <= '9') { n = strtol(argv[i] + 1, NULL, 10); continue; }
    if (argv[i][1] == 'n' && argv[i][2] != 0) { parse_count_arg(argv[i] + 2, &n, &nmode); continue; }
    if (argv[i][1] == 'c' && argv[i][2] != 0) { bytes = strtol(argv[i] + 2, NULL, 10); continue; }
  }
  if (n < 0) n = 0;
  int files = argc - i;
  if (files == 0) {
    size_t len = 0;
    char *data = io_read_all(io, &len);
    if (bytes >= 0) {
      size_t take = (size_t)bytes < len ? (size_t)bytes : len;
      io_write(io, data, take);
      return 0;
    }
    long total = 0;
    for (size_t k = 0; k < len; k++) if (data[k] == '\n') total++;
    if (len > 0 && data[len - 1] != '\n') total++;
    long keep = nmode < 0 ? (total - n > 0 ? total - n : 0) : n;
    size_t pos = 0;
    while (pos < len && keep > 0) {
      size_t e = pos;
      while (e < len && data[e] != '\n') e++;
      io_write(io, data + pos, e - pos);
      io_writes(io, "\n");
      pos = e < len ? e + 1 : e;
      keep--;
    }
    return 0;
  }
  int rc = 0;
  for (int k = i; k < argc; k++) {
    if (files > 1) io_printf(io, "==> %s <==\n", argv[k]);
    size_t len = 0;
    char *data = read_text(argv[k], io, &len);
    if (data == NULL) { need_file(io, "head", argv[k]); rc = 1; continue; }
    if (bytes >= 0) {
      size_t take = (size_t)bytes < len ? (size_t)bytes : len;
      io_write(io, data, take);
      io_writes(io, "\n");
    } else {
      long total = 0;
      for (size_t x = 0; x < len; x++) if (data[x] == '\n') total++;
      if (len > 0 && data[len - 1] != '\n') total++;
      long keep = nmode < 0 ? (total - n > 0 ? total - n : 0) : n;
      size_t pos = 0;
      while (pos < len && keep > 0) {
        size_t e = pos;
        while (e < len && data[e] != '\n') e++;
        io_write(io, data + pos, e - pos);
        io_writes(io, "\n");
        pos = e < len ? e + 1 : e;
        keep--;
      }
    }
  }
  return rc;
}

/* tail 起点：plus 模式从第 n 行开始（+1 = 全文），否则取最后 n 行。 */
static size_t tail_start(const char *data, size_t len, long n, int plus) {
  if (plus) {
    long skip = n > 0 ? n - 1 : 0;
    size_t pos = 0;
    while (skip > 0 && pos < len) {
      while (pos < len && data[pos] != '\n') pos++;
      if (pos < len) pos++;
      skip--;
    }
    return pos;
  }
  if (n <= 0) return len;
  long count = 0;
  size_t start = len;
  while (start > 0 && count < n) {
    start--;
    if (data[start] == '\n' && start + 1 < len) count++;
  }
  if (start > 0) start++;
  return start;
}

static int u_tail(Shell *sh, char **argv, int argc, IO *io) {
  (void)sh;
  long n = 10, bytes = -1;
  int nmode = 0;
  int i = 1;
  for (; i < argc; i++) {
    if (argv[i][0] != '-' || argv[i][1] == 0) break;
    if (strcmp(argv[i], "-n") == 0 && i + 1 < argc) { parse_count_arg(argv[++i], &n, &nmode); continue; }
    if (argv[i][1] == 'n' && argv[i][2] != 0) { parse_count_arg(argv[i] + 2, &n, &nmode); continue; }
    if (strcmp(argv[i], "-c") == 0 && i + 1 < argc) { bytes = strtol(argv[++i], NULL, 10); continue; }
    if (argv[i][1] == 'c' && argv[i][2] != 0) { bytes = strtol(argv[i] + 2, NULL, 10); continue; }
    if (argv[i][1] >= '0' && argv[i][1] <= '9') { n = strtol(argv[i] + 1, NULL, 10); nmode = 0; continue; }
  }
  int files = argc - i;
  if (files == 0) {
    size_t len = 0;
    char *data = io_read_all(io, &len);
    if (bytes >= 0) {
      size_t take = (size_t)bytes < len ? (size_t)bytes : len;
      io_write(io, data + len - take, take);
      return 0;
    }
    size_t start = tail_start(data, len, n, nmode > 0);
    io_write(io, data + start, len - start);
    return 0;
  }
  int rc = 0;
  for (int k = i; k < argc; k++) {
    if (files > 1) io_printf(io, "==> %s <==\n", argv[k]);
    size_t len = 0;
    char *data = read_text(argv[k], io, &len);
    if (data == NULL) { need_file(io, "tail", argv[k]); rc = 1; continue; }
    if (bytes >= 0) {
      size_t take = (size_t)bytes < len ? (size_t)bytes : len;
      io_write(io, data + len - take, take);
      if (len == 0 || data[len - 1] != '\n') io_writes(io, "\n");
      continue;
    }
    size_t start = tail_start(data, len, n, nmode > 0);
    io_write(io, data + start, len - start);
    if (len > 0 && data[len - 1] != '\n') io_writes(io, "\n");
  }
  return rc;
}

/* ------------------------------------------------------------------- wc */

static size_t utf8_count(const char *s, size_t n) {
  size_t c = 0;
  for (size_t i = 0; i < n; i++) {
    if (((unsigned char)s[i] & 0xC0) != 0x80) c++;
  }
  return c;
}

static int u_wc(Shell *sh, char **argv, int argc, IO *io) {
  (void)sh;
  int lines = 0, words = 0, bytes = 0, chars = 0;
  int i = 1;
  for (; i < argc; i++) {
    if (argv[i][0] != '-') break;
    for (const char *p = argv[i] + 1; *p != 0; p++) {
      if (*p == 'l') lines = 1;
      else if (*p == 'w') words = 1;
      else if (*p == 'c') bytes = 1;
      else if (*p == 'm') chars = 1;
    }
  }
  if (!lines && !words && !bytes && !chars) { lines = words = bytes = 1; }
  int files = argc - i;
  unsigned long long tl = 0, tw = 0, tb = 0;
  if (files == 0) {
    size_t len = 0;
    char *data = io_read_all(io, &len);
    unsigned long long l = 0, w = 0;
    int inword = 0;
    for (size_t k = 0; k < len; k++) {
      if (data[k] == '\n') l++;
      if (data[k] == ' ' || data[k] == '\t' || data[k] == '\n' || data[k] == '\r') inword = 0;
      else if (!inword) { inword = 1; w++; }
    }
    if (lines) io_printf(io, "%llu", l);
    if (words) io_printf(io, lines ? " %llu" : "%llu", w);
    if (bytes) io_printf(io, (lines || words) ? " %zu" : "%zu", len);
    if (chars) io_printf(io, " %zu", utf8_count(data, len));
    io_writes(io, "\n");
    return 0;
  }
  for (int k = i; k < argc; k++) {
    size_t len = 0;
    char *data = read_text(argv[k], io, &len);
    if (data == NULL) { need_file(io, "wc", argv[k]); continue; }
    unsigned long long l = 0, w = 0;
    int inword = 0;
    for (size_t x = 0; x < len; x++) {
      if (data[x] == '\n') l++;
      if (data[x] == ' ' || data[x] == '\t' || data[x] == '\n' || data[x] == '\r') inword = 0;
      else if (!inword) { inword = 1; w++; }
    }
    tl += l; tw += w; tb += len;
    if (lines) io_printf(io, "%8llu", l);
    if (words) io_printf(io, "%8llu", w);
    if (bytes) io_printf(io, "%8zu", len);
    if (chars) io_printf(io, "%8zu", utf8_count(data, len));
    io_printf(io, " %s\n", argv[k]);
  }
  if (files > 1) {
    if (lines) io_printf(io, "%8llu", tl);
    if (words) io_printf(io, "%8llu", tw);
    if (bytes) io_printf(io, "%8llu", tb);
    io_writes(io, " total\n");
  }
  return 0;
}

/* ----------------------------------------------------------------- grep */

typedef struct {
  int n, i, v, l, c, q, w, H, h, F, o, bre, recurse, icase;
  const char *pat;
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

static void grep_emit_o(GrepCtx *g, const char *line, const char *label, long lineno) {
  size_t len = strlen(line);
  size_t pos = 0;
  int any = 0;
  while (pos <= len) {
    size_t so = 0, eo = 0;
    int hit = 0;
    if (g->F) {
      size_t m = strlen(g->pat);
      if (m == 0) break;
      for (size_t i = pos; i + m <= len; i++) {
        size_t k = 0;
        while (k < m) {
          char a = line[i + k], bch = g->pat[k];
          if (g->icase) {
            if (a >= 'A' && a <= 'Z') a = (char)(a + 32);
            if (bch >= 'A' && bch <= 'Z') bch = (char)(bch + 32);
          }
          if (a != bch) break;
          k++;
        }
        if (k == m) { so = i; eo = i + m; hit = 1; break; }
      }
    } else {
      char *pat = g->bre ? bre_to_ere(g->pat) : (char *)g->pat;
      hit = sb_match_ere_span(pat, line + pos, g->icase, &so, &eo);
      if (hit) { so += pos; eo += pos; }
    }
    if (!hit) break;
    if (eo == so) {
      if (pos >= len) break;
      pos++;
      continue;
    }
    any = 1;
    if (g->files_seen > 1 || g->H) {
      if (g->n) io_printf(g->io, "%s:%ld:", label != NULL ? label : "-", lineno);
      else io_printf(g->io, "%s:", label != NULL ? label : "-");
    } else if (g->n) {
      io_printf(g->io, "%ld:", lineno);
    }
    io_write(g->io, line + so, eo - so);
    io_writes(g->io, "\n");
    pos = eo;
  }
  (void)any;
}

static int grep_match(GrepCtx *g, const char *line) {
  char *pat = (!g->F && g->bre) ? bre_to_ere(g->pat) : (char *)g->pat;
  if (g->F) {
    if (g->icase) {
      size_t n = strlen(line), m = strlen(g->pat);
      if (m == 0) return 1;
      for (size_t i = 0; i + m <= n; i++) {
        size_t k = 0;
        while (k < m && (line[i + k] == g->pat[k] ||
               (line[i + k] >= 'A' && line[i + k] <= 'Z' && line[i + k] + 32 == g->pat[k]) ||
               (g->pat[k] >= 'A' && g->pat[k] <= 'Z' && g->pat[k] + 32 == line[i + k]))) k++;
        if (k == m) {
          if (g->w) {
            int lb = i == 0 || !((line[i - 1] >= 'a' && line[i - 1] <= 'z') || (line[i - 1] >= 'A' && line[i - 1] <= 'Z') || (line[i - 1] >= '0' && line[i - 1] <= '9') || line[i - 1] == '_');
            int rb = line[i + m] == 0 || !((line[i + m] >= 'a' && line[i + m] <= 'z') || (line[i + m] >= 'A' && line[i + m] <= 'Z') || (line[i + m] >= '0' && line[i + m] <= '9') || line[i + m] == '_');
            if (lb && rb) return 1;
          } else return 1;
        }
      }
      return 0;
    }
    return strstr(line, g->pat) != NULL;
  }
  if (g->w) {
    size_t so = 0, eo = 0;
    if (!sb_match_ere_span(pat, line, g->icase, &so, &eo)) return 0;
    int lb = so == 0 || !((line[so - 1] >= 'a' && line[so - 1] <= 'z') || (line[so - 1] >= 'A' && line[so - 1] <= 'Z') || (line[so - 1] >= '0' && line[so - 1] <= '9') || line[so - 1] == '_');
    int rb = line[eo] == 0 || !((line[eo] >= 'a' && line[eo] <= 'z') || (line[eo] >= 'A' && line[eo] <= 'Z') || (line[eo] >= '0' && line[eo] <= '9') || line[eo] == '_');
    return lb && rb;
  }
  return sb_match_ere(pat, line, g->icase);
}

static void grep_file(GrepCtx *g, const char *path, const char *label) {
  LR r;
  if (!lr_open(&r, path, g->io)) {
    io_eprintf(g->io, "grep: %s: no such file\n", path);
    g->status = 2;
    return;
  }
  Sbuf line;
  sbuf_init(&line);
  long lineno = 0, hits = 0;
  while (lr_line(&r, &line)) {
    lineno++;
    int m = grep_match(g, line.p == NULL ? "" : line.p);
    if (g->v) m = !m;
    if (!m) continue;
    hits++;
    g->status = 0;
    if (g->q) { g->status = 0; lr_close(&r); return; }
    if (g->l) { io_printf(g->io, "%s\n", label != NULL ? label : path); lr_close(&r); return; }
    if (g->c) continue;
    if (g->o) {
      if (!g->v) grep_emit_o(g, line.p == NULL ? "" : line.p, label != NULL ? label : path, lineno);
      continue;
    }
    if ((g->files_seen > 1 || g->H) && !g->h) {
      if (g->n) io_printf(g->io, "%s:%ld:", label != NULL ? label : path, lineno);
      else io_printf(g->io, "%s:", label != NULL ? label : path);
    } else if (g->n) {
      io_printf(g->io, "%ld:", lineno);
    }
    io_write(g->io, line.p, line.len);
    io_writes(g->io, "\n");
  }
  if (g->c) {
    if (g->files_seen > 1 || g->H) io_printf(g->io, "%s:%ld\n", label != NULL ? label : path, hits);
    else io_printf(g->io, "%ld\n", hits);
  }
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
  const char *pat = NULL;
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
      if (strcmp(a, "-e") == 0 && i + 1 < argc) { pat = argv[++i]; continue; }
      for (const char *p = a + 1; *p != 0; p++) {
        switch (*p) {
          case 'n': g.n = 1; break;
          case 'i': g.icase = 1; break;
          case 'v': g.v = 1; break;
          case 'l': g.l = 1; break;
          case 'c': g.c = 1; break;
          case 'q': g.q = 1; break;
          case 'w': g.w = 1; break;
          case 'H': g.H = 1; break;
          case 'h': g.h = 1; break;
          case 'o': g.o = 1; break;
          case 'F': g.F = 1; break;
          case 'E': g.F = 0; g.bre = 0; break;
          case 'G': g.F = 0; g.bre = 1; break;
          case 'r': case 'R': g.recurse = 1; break;
          case 'e': if (i + 1 < argc) pat = argv[++i]; break;
          default: break;
        }
      }
      continue;
    }
    if (pat == NULL) { pat = a; continue; }
    if (nfiles < 256) files[nfiles++] = a;
  }
  if (pat == NULL) {
    io_ewrites(io, "grep: usage: grep [options] pattern [files...]\n");
    return 2;
  }
  g.pat = pat;
  if (g.recurse && nfiles == 0) files[nfiles++] = ".";
  if (nfiles == 0) {
    g.files_seen = 1;
    grep_file(&g, "-", NULL);
    return g.q ? g.status : (g.status == 2 ? 2 : (g.status == 0 ? 0 : 1));
  }
  if (!g.l && !g.c && !g.q) {
    g.files_seen = nfiles;
  }
  for (int i = 0; i < nfiles; i++) {
    DWORD a = 0;
    if (attrs_of(files[i], &a)) {
      if ((a & FILE_ATTRIBUTE_DIRECTORY) && g.recurse) grep_walk(&g, files[i], 0);
         else if (grep_accept(&g, files[i])) grep_file(&g, files[i], files[i]);
    } else {
      io_eprintf(io, "grep: %s: no such file\n", files[i]);
      g.error = 1;
    }
  }
  if (g.q) return g.error ? 2 : g.status;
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

static void sed_replace(const char *pat, const char *rep, int global, const char *line, Sbuf *out) {
  /* GNU sed 的空匹配规则：紧贴在上一处匹配末尾的空匹配不替换，而是原样复制
   * 一个字符后继续。否则把 a-star 全局替换成 X 时，"abc" 会得到 "XXbXcX"
   * （多出一个 X）。 */
  size_t pos = 0, last_end = 0;
  int had = 0;
  for (;;) {
    size_t so = 0, eo = 0;
    if (!sb_match_ere_span(pat, line + pos, 0, &so, &eo)) break;
    size_t abs_so = pos + so, abs_eo = pos + eo;
    if (had && eo == 0 && abs_so == last_end) {
      if (line[abs_so] == 0) break;
      sbuf_add(out, line + pos, abs_so - pos + 1);
      pos = abs_so + 1;
      continue;
    }
    sbuf_add(out, line + pos, abs_so - pos);
    for (const char *r = rep; *r != 0; r++) {
      if (*r == '&') sbuf_add(out, line + abs_so, abs_eo - abs_so);
      else if (*r == '\\' && r[1] != 0) { sbuf_addc(out, r[1]); r++; }
      else sbuf_addc(out, *r);
    }
    pos = abs_eo;
    last_end = abs_eo;
    had = 1;
    if (!global) break;
    if (eo == 0) {
      if (line[pos] == 0) break;
      sbuf_addc(out, line[pos]);
      pos++;
    }
  }
  sbuf_adds(out, line + pos);
}

typedef struct { int kind; long num; char *re; } SedAddr; /* 1=行号 2=$ 3=/re/ */

static int sed_parse_addr(const char **pp, SedAddr *a) {
  const char *p = *pp;
  while (*p == ' ') p++;
  if (*p >= '0' && *p <= '9') {
    char *end = NULL;
    a->kind = 1;
    a->num = strtol(p, &end, 10);
    p = end;
  } else if (*p == '$') {
    a->kind = 2;
    p++;
  } else if (*p == '/') {
    const char *close = strchr(p + 1, '/');
    if (close == NULL) return 0;
    a->kind = 3;
    a->re = sb_strndup(p + 1, (size_t)(close - p - 1));
    p = close + 1;
  } else {
    return 0;
  }
  *pp = p;
  return 1;
}

static int sed_addr_hit(const SedAddr *a, const char *line, long lineno, long total) {
  if (a->kind == 1) return lineno == a->num;
  if (a->kind == 2) return lineno == total;
  return sb_match_ere(a->re, line, 0);
}

static int u_sed(Shell *sh, char **argv, int argc, IO *io) {
  (void)sh;
  int quiet = 0;
  const char *script = NULL;
  const char *files[64];
  int nfiles = 0;
  int inplace = 0;
  for (int i = 1; i < argc; i++) {
    const char *a = argv[i];
    if (a[0] == '-' && a[1] != 0) {
      if (a[1] == 'n') { quiet = 1; continue; }
      if (a[1] == 'e' && i + 1 < argc) { script = argv[++i]; continue; }
      if (a[1] == 'i') { inplace = 1; continue; }
      continue;
    }
    if (script == NULL) { script = a; continue; }
    if (nfiles < 64) files[nfiles++] = a;
  }
  if (script == NULL) {
    io_ewrites(io, "sed: usage: sed [-n] [-e] 'script' [files...]\n");
    return 2;
  }
  if (nfiles == 0) files[nfiles++] = "-";
  /* Split on `;`，但跳过 s///、y/// 里的分隔符与转义（s/;/:/g 不能拆坏）。 */
  char *cmds[32];
  int ncmds = 0;
  char *copy = sb_strdup(script);
  {
    char *p = copy, *start = copy;
    int in_s = 0, part = 0;
    char delim = 0;
    while (*p != 0) {
      if (!in_s && (*p == 's' || *p == 'y') && p[1] != 0 && p[1] != ';' &&
          p[1] != ' ' && p[1] != '\t' && p[1] != '\n') {
        in_s = 1;
        delim = p[1];
        part = 0;
        p += 2;
        continue;
      }
      if (in_s) {
        if (*p == '\\' && p[1] != 0) { p += 2; continue; }
        if (*p == delim) {
          part++;
          if (part == 2) in_s = 0;
          p++;
          continue;
        }
        p++;
        continue;
      }
      if (*p == ';') {
        *p = 0;
        while (*start == ' ') start++;
        if (*start != 0 && ncmds < 32) cmds[ncmds++] = start;
        p++;
        start = p;
        continue;
      }
      p++;
    }
    while (*start == ' ') start++;
    if (*start != 0 && ncmds < 32) cmds[ncmds++] = start;
  }
  int rc = 0;
  for (int fi = 0; fi < nfiles; fi++) {
    size_t len = 0;
    char *data = fi == 0 && strcmp(files[fi], "-") == 0 ? io_read_all(io, &len) : read_text(files[fi], io, &len);
    if (data == NULL) { io_eprintf(io, "sed: %s: no such file\n", files[fi]); rc = 2; continue; }
    Sbuf out;
    sbuf_init(&out);
    size_t pos = 0;
    long lineno = 0;
    long total = 0;
    for (size_t k = 0; k < len; k++) if (data[k] == '\n') total++;
    if (len > 0 && data[len - 1] != '\n') total++;
    int rng_on[32];
    memset(rng_on, 0, sizeof(rng_on));
    while (pos < len) {
      size_t e = pos;
      while (e < len && data[e] != '\n') e++;
      char *line = sb_strndup(data + pos, e - pos);
      lineno++;
      int deleted = 0, printed = 0;
      for (int ci = 0; ci < ncmds; ci++) {
        char *cmd = cmds[ci];
        const char *pp = cmd;
        SedAddr a1, a2;
        memset(&a1, 0, sizeof(a1));
        memset(&a2, 0, sizeof(a2));
        int has1 = sed_parse_addr(&pp, &a1);
        int has2 = 0;
        if (has1 && *pp == ',') { pp++; has2 = sed_parse_addr(&pp, &a2); }
        int active;
        if (!has1) {
          active = 1;
        } else if (!has2) {
          active = sed_addr_hit(&a1, line, lineno, total);
        } else {
          int started_now = 0;
          if (rng_on[ci]) {
            active = 1;
          } else {
            active = sed_addr_hit(&a1, line, lineno, total);
            started_now = active;
          }
          if (started_now) rng_on[ci] = 1;
          /* 区间起点当行不参与终点匹配（行号终点除外，`2,2p` 要生效）。 */
          if (active && (!started_now || a2.kind == 1) &&
              sed_addr_hit(&a2, line, lineno, total)) {
            rng_on[ci] = 0;
          }
        }
        cmd = (char *)pp;
        while (*cmd == ' ') cmd++;
        if (!active) continue;
        if (cmd[0] == 's' && cmd[1] != 0) {
          char delim = cmd[1];
          char *p1 = cmd + 2;
          char *p2 = strchr(p1, delim);
          if (p2 == NULL) continue;
          char *p3 = strchr(p2 + 1, delim);
          if (p3 == NULL) p3 = p2 + 1 + strlen(p2 + 1);
          char *pat = sb_strndup(p1, (size_t)(p2 - p1));
          char *rep = sb_strndup(p2 + 1, (size_t)(p3 - p2 - 1));
          int global = strchr(p3, 'g') != NULL;
          Sbuf nb;
          sbuf_init(&nb);
          sed_replace(pat, rep, global, line, &nb);
          line = sbuf_take(&nb);
        } else if (cmd[0] == 'd') {
          deleted = 1;
          break;
        } else if (cmd[0] == 'p') {
          printed = 1;
        } else if (cmd[0] == 'q') {
          break;
        }
      }
      if (!deleted && (!quiet || printed)) {
        sbuf_adds(&out, line);
        sbuf_addc(&out, '\n');
      }
      if (deleted && quiet) { /* nothing */ }
      if (e >= len) break;
      pos = e + 1;
    }
    if (inplace && strcmp(files[fi], "-") != 0) {
      sb_write_file(files[fi], out.p == NULL ? "" : out.p, out.len, 0);
    } else {
      io_write(io, out.p == NULL ? "" : out.p, out.len);
    }
  }
  return rc;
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

static int g_sort_num, g_sort_rev, g_sort_fold;

static int sort_cmp(const void *a, const void *b) {
  const char *x = *(const char *const *)a;
  const char *y = *(const char *const *)b;
  int c;
  if (g_sort_num) {
    double dx = atof(x), dy = atof(y);
    c = dx < dy ? -1 : (dx > dy ? 1 : 0);
  } else if (g_sort_fold) {
    c = _stricmp(x, y);
  } else {
    c = strcmp(x, y);
  }
  return g_sort_rev ? -c : c;
}

static int u_sort(Shell *sh, char **argv, int argc, IO *io) {
  (void)sh;
  int unique = 0;
  int i = 1;
  g_sort_num = 0; g_sort_rev = 0; g_sort_fold = 0;
  for (; i < argc; i++) {
    if (argv[i][0] != '-') break;
    for (const char *p = argv[i] + 1; *p != 0; p++) {
      if (*p == 'n') g_sort_num = 1;
      else if (*p == 'r') g_sort_rev = 1;
      else if (*p == 'u') unique = 1;
      else if (*p == 'f') g_sort_fold = 1;
      else if (*p == 'k' || *p == 't') { /* keep simple: ignore */ }
    }
  }
  StrList l;
  memset(&l, 0, sizeof(l));
  if (i >= argc) {
    LR r;
    if (!lr_open(&r, "-", io)) { return 1; }
    Sbuf line;
    sbuf_init(&line);
    while (lr_line(&r, &line)) sl_push(&l, sb_strdup(line.p == NULL ? "" : line.p));
    lr_close(&r);
  } else {
    for (; i < argc; i++) {
      LR r;
      if (!lr_open(&r, argv[i], io)) { io_eprintf(io, "sort: %s: no such file\n", argv[i]); continue; }
      Sbuf line;
      sbuf_init(&line);
      while (lr_line(&r, &line)) sl_push(&l, sb_strdup(line.p == NULL ? "" : line.p));
      lr_close(&r);
    }
  }
  qsort(l.v, (size_t)l.n, sizeof(char *), sort_cmp);
  for (int k = 0; k < l.n; k++) {
    if (unique && k > 0 && sort_cmp(&l.v[k - 1], &l.v[k]) == 0) continue;
    io_printf(io, "%s\n", l.v[k]);
  }
  return 0;
}

static int u_uniq(Shell *sh, char **argv, int argc, IO *io) {
  (void)sh;
  int count = 0, only_dup = 0, only_uniq = 0;
  int i = 1;
  for (; i < argc; i++) {
    if (argv[i][0] != '-') break;
    for (const char *p = argv[i] + 1; *p != 0; p++) {
      if (*p == 'c') count = 1;
      else if (*p == 'd') only_dup = 1;
      else if (*p == 'u') only_uniq = 1;
    }
  }
  LR r;
  if (!lr_open(&r, i < argc ? argv[i] : "-", io)) return 1;
  Sbuf line, prev;
  sbuf_init(&line);
  sbuf_init(&prev);
  int have = 0, n = 0;
  while (lr_line(&r, &line)) {
    if (have && strcmp(prev.p == NULL ? "" : prev.p, line.p == NULL ? "" : line.p) == 0) { n++; continue; }
    if (have) {
      if (!(only_dup && n < 2) && !(only_uniq && n > 1)) {
        if (count) io_printf(io, "%7d %s\n", n, prev.p == NULL ? "" : prev.p);
        else io_printf(io, "%s\n", prev.p == NULL ? "" : prev.p);
      }
    }
    /* 0.7.0：prev 必须先清空再写入。旧实现直接 sbuf_add 累加，于是每换一行 new content
     * 就变成「上一行+本行」（`False` → `FalseTrue` → `FalseTrueTrue`…），真机
     * long-needle-aggr-L-0 的 `grep|awk|sort|uniq -c` 因此输出 21,614 字符的阶梯，
     * 模型以为统计坏了，白烧 6.6k 字思考 + 一整步校验脚本。 */
    prev.len = 0;
    if (line.len > 0) { sbuf_add(&prev, line.p, line.len); prev.p[prev.len] = 0; }
    else if (prev.p != NULL) prev.p[0] = 0;
    n = 1;
    have = 1;
  }
  if (have) {
    if (!(only_dup && n < 2) && !(only_uniq && n > 1)) {
      if (count) io_printf(io, "%7d %s\n", n, prev.p == NULL ? "" : prev.p);
      else io_printf(io, "%s\n", prev.p == NULL ? "" : prev.p);
    }
  }
  lr_close(&r);
  return 0;
}

static char *cut_range(const char *line, const char *list, char delim) {
  Sbuf b;
  sbuf_init(&b);
  int field = 1;
  int emitted = 0;
  const char *p = line;
  for (;;) {
    const char *e = p;
    while (*e != 0 && !(delim != 0 ? *e == delim : (*e == ' ' || *e == '\t'))) e++;
    int want = 0;
    char *spec = sb_strdup(list);
    char *save = NULL;
    for (char *tok = strtok_s(spec, ",", &save); tok != NULL; tok = strtok_s(NULL, ",", &save)) {
      long a = strtol(tok, NULL, 10), z = a;
      char *dash = strchr(tok, '-');
      if (dash != NULL) {
        if (dash == tok) z = strtol(dash + 1, NULL, 10);
        else if (dash[1] == 0) z = 1000000;
        else z = strtol(dash + 1, NULL, 10);
      }
      if (field >= a && field <= z) want = 1;
    }
    if (want) {
      if (emitted) sbuf_addc(&b, delim != 0 ? delim : ' ');
      sbuf_add(&b, p, (size_t)(e - p));
      emitted = 1;
    }
    field++;
    if (*e == 0) break;
    p = e + 1;
  }
  return sbuf_take(&b);
}

static int u_cut(Shell *sh, char **argv, int argc, IO *io) {
  (void)sh;
  const char *fields = NULL;
  char delim = '\t';
  int i = 1;
  for (; i < argc; i++) {
    if (argv[i][0] != '-') break;
    if (strcmp(argv[i], "-d") == 0 && i + 1 < argc) { delim = argv[++i][0]; continue; }
    if (argv[i][1] == 'd' && argv[i][2] != 0) { delim = argv[i][2]; continue; }
    if (strcmp(argv[i], "-f") == 0 && i + 1 < argc) { fields = argv[++i]; continue; }
    if (argv[i][1] == 'f' && argv[i][2] != 0) { fields = argv[i] + 2; continue; }
  }
  if (fields == NULL) { io_ewrites(io, "cut: you must specify -f list\n"); return 2; }
  LR r;
  if (!lr_open(&r, i < argc ? argv[i] : "-", io)) return 1;
  Sbuf line;
  sbuf_init(&line);
  while (lr_line(&r, &line)) {
    char *out = cut_range(line.p == NULL ? "" : line.p, fields, delim);
    io_printf(io, "%s\n", out);
  }
  lr_close(&r);
  return 0;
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
  for (int k = i; k < argc; k++) sb_write_file(argv[k], data, len, append);
  io_write(io, data, len);
  return 0;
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

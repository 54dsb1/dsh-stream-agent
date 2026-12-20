#include "sb.h"
#include <stdio.h>
#include <string.h>
#include <stdlib.h>

/* ------------------------------------------------------------------ arena */
typedef struct Block { struct Block *next; size_t used, cap; char data[1]; } Block;
static Block *g_blocks;

void *sb_alloc(size_t n) {
  n = (n + 15u) & ~(size_t)15u;
  if (g_blocks == NULL || g_blocks->cap - g_blocks->used < n) {
    size_t cap = n > 262144u ? n : 262144u;
    Block *b = (Block *)malloc(sizeof(Block) + cap);
    if (b == NULL) {
      fputs("streambash: out of memory\n", stderr);
      ExitProcess(127);
    }
    b->cap = cap;
    b->used = 0;
    b->next = g_blocks;
    g_blocks = b;
  }
  void *p = g_blocks->data + g_blocks->used;
  g_blocks->used += n;
  memset(p, 0, n);
  return p;
}

char *sb_strndup(const char *s, size_t n) {
  char *p = (char *)sb_alloc(n + 1);
  if (n > 0) memcpy(p, s, n);
  p[n] = 0;
  return p;
}

char *sb_strdup(const char *s) { return sb_strndup(s, strlen(s)); }

char *sb_strfmt(const char *fmt, ...) {
  va_list ap;
  va_start(ap, fmt);
  va_list cp;
  va_copy(cp, ap);
  int n = vsnprintf(NULL, 0, fmt, cp);
  va_end(cp);
  if (n < 0) n = 0;
  char *p = (char *)sb_alloc((size_t)n + 1);
  vsnprintf(p, (size_t)n + 1, fmt, ap);
  va_end(ap);
  return p;
}

/* ------------------------------------------------------------------ sbuf */
void sbuf_init(Sbuf *b) { b->p = NULL; b->len = b->cap = 0; }

static void sbuf_grow(Sbuf *b, size_t need) {
  if (b->len + need + 1 <= b->cap) return;
  size_t cap = b->cap == 0 ? 256 : b->cap;
  while (cap < b->len + need + 1) cap *= 2;
  char *next = (char *)realloc(b->p, cap);
  if (next == NULL) {
    fputs("streambash: out of memory\n", stderr);
    ExitProcess(127);
  }
  b->p = next;
  b->cap = cap;
}

void sbuf_add(Sbuf *b, const char *s, size_t n) {
  if (n == 0) return;
  sbuf_grow(b, n);
  memcpy(b->p + b->len, s, n);
  b->len += n;
  b->p[b->len] = 0;
}

void sbuf_addc(Sbuf *b, char c) { sbuf_add(b, &c, 1); }
void sbuf_adds(Sbuf *b, const char *s) { sbuf_add(b, s, strlen(s)); }

void sbuf_addf(Sbuf *b, const char *fmt, ...) {
  va_list ap;
  va_start(ap, fmt);
  va_list cp;
  va_copy(cp, ap);
  int n = vsnprintf(NULL, 0, fmt, cp);
  va_end(cp);
  if (n > 0) {
    sbuf_grow(b, (size_t)n);
    vsnprintf(b->p + b->len, (size_t)n + 1, fmt, ap);
    b->len += (size_t)n;
  }
  va_end(ap);
}

char *sbuf_take(Sbuf *b) {
  char *p = sb_strndup(b->p == NULL ? "" : b->p, b->len);
  free(b->p);
  b->p = NULL;
  b->len = b->cap = 0;
  return p;
}

/* --------------------------------------------------------------- strings */
wchar_t *sb_wide(const char *s) {
  if (s == NULL) return NULL;
  int n = MultiByteToWideChar(CP_UTF8, 0, s, -1, NULL, 0);
  if (n <= 0) {
    n = MultiByteToWideChar(CP_ACP, 0, s, -1, NULL, 0);
    if (n <= 0) return NULL;
    wchar_t *w = (wchar_t *)sb_alloc((size_t)n * sizeof(wchar_t));
    MultiByteToWideChar(CP_ACP, 0, s, -1, w, n);
    return w;
  }
  wchar_t *w = (wchar_t *)sb_alloc((size_t)n * sizeof(wchar_t));
  MultiByteToWideChar(CP_UTF8, 0, s, -1, w, n);
  return w;
}

char *sb_utf8(const wchar_t *w) {
  if (w == NULL) return NULL;
  int n = WideCharToMultiByte(CP_UTF8, 0, w, -1, NULL, 0, NULL, NULL);
  if (n <= 0) return sb_strdup("");
  char *s = (char *)sb_alloc((size_t)n);
  WideCharToMultiByte(CP_UTF8, 0, w, -1, s, n, NULL, NULL);
  return s;
}

static int lower(int c) { return (c >= 'A' && c <= 'Z') ? c + 32 : c; }

int sb_ci_eq(const char *a, const char *b) {
  while (*a != 0 && *b != 0) {
    if (lower((unsigned char)*a) != lower((unsigned char)*b)) return 0;
    a++; b++;
  }
  return *a == *b;
}

int sb_ci_prefix(const char *s, const char *p) {
  while (*p != 0) {
    if (lower((unsigned char)*s) != lower((unsigned char)*p)) return 0;
    s++; p++;
  }
  return 1;
}

int sb_eq(const char *a, const char *b) { return strcmp(a, b) == 0; }

/* -------------------------------------------------------------------- io */
IO SB_IO_STD = { NULL, NULL, NULL };

static HANDLE real_out(IO *io) {
  if (io != NULL && io->out != NULL) return io->out;
  return GetStdHandle(STD_OUTPUT_HANDLE);
}
static HANDLE real_err(IO *io) {
  if (io != NULL && io->err != NULL) return io->err;
  return GetStdHandle(STD_ERROR_HANDLE);
}

void io_write(IO *io, const char *s, size_t n) {
  HANDLE h = real_out(io);
  while (n > 0) {
    DWORD chunk = n > 0x40000000u ? 0x40000000u : (DWORD)n;
    DWORD wrote = 0;
    if (!WriteFile(h, s, chunk, &wrote, NULL) || wrote == 0) break;
    s += wrote;
    n -= wrote;
  }
}

void io_writes(IO *io, const char *s) { io_write(io, s, strlen(s)); }

void io_ewrite(IO *io, const char *s, size_t n) {
  HANDLE h = real_err(io);
  while (n > 0) {
    DWORD chunk = n > 0x40000000u ? 0x40000000u : (DWORD)n;
    DWORD wrote = 0;
    if (!WriteFile(h, s, chunk, &wrote, NULL) || wrote == 0) break;
    s += wrote;
    n -= wrote;
  }
}

void io_ewrites(IO *io, const char *s) { io_ewrite(io, s, strlen(s)); }

void io_printf(IO *io, const char *fmt, ...) {
  va_list ap;
  va_start(ap, fmt);
  char stackbuf[2048];
  int n = vsnprintf(stackbuf, sizeof(stackbuf), fmt, ap);
  va_end(ap);
  if (n < 0) return;
  if ((size_t)n < sizeof(stackbuf)) {
    io_write(io, stackbuf, (size_t)n);
    return;
  }
  char *big = (char *)malloc((size_t)n + 1);
  if (big == NULL) return;
  va_start(ap, fmt);
  vsnprintf(big, (size_t)n + 1, fmt, ap);
  va_end(ap);
  io_write(io, big, (size_t)n);
  free(big);
}

void io_eprintf(IO *io, const char *fmt, ...) {
  va_list ap;
  va_start(ap, fmt);
  char stackbuf[2048];
  int n = vsnprintf(stackbuf, sizeof(stackbuf), fmt, ap);
  va_end(ap);
  if (n < 0) return;
  if ((size_t)n < sizeof(stackbuf)) {
    io_ewrite(io, stackbuf, (size_t)n);
    return;
  }
  char *big = (char *)malloc((size_t)n + 1);
  if (big == NULL) return;
  va_start(ap, fmt);
  vsnprintf(big, (size_t)n + 1, fmt, ap);
  va_end(ap);
  io_ewrite(io, big, (size_t)n);
  free(big);
}

char *io_read_all(IO *io, size_t *len) {
  HANDLE h = io != NULL && io->in != NULL ? io->in : GetStdHandle(STD_INPUT_HANDLE);
  Sbuf b;
  sbuf_init(&b);
  char *chunk = (char *)sb_alloc(SB_READ_CHUNK);
  for (;;) {
    DWORD got = 0;
    if (!ReadFile(h, chunk, SB_READ_CHUNK, &got, NULL) || got == 0) break;
    sbuf_add(&b, chunk, got);
  }
  if (len != NULL) *len = b.len;
  return sbuf_take(&b);
}

int sb_read_line(IO *io, Sbuf *line) {
  HANDLE h = io != NULL && io->in != NULL ? io->in : GetStdHandle(STD_INPUT_HANDLE);
  line->len = 0;
  if (line->p != NULL) line->p[0] = 0;
  char c;
  int any = 0;
  for (;;) {
    DWORD got = 0;
    if (!ReadFile(h, &c, 1, &got, NULL) || got == 0) break;
    any = 2;
    if (c == '\n') {
      if (line->len && line->p[line->len-1]=='\r') line->p[--line->len]=0;
      return 1;
    }
    if (c) sbuf_addc(line,c);
  }
  return any;
}

int io_is_console(IO *io) {
  HANDLE h = io != NULL && io->out != NULL ? io->out : GetStdHandle(STD_OUTPUT_HANDLE);
  DWORD mode = 0;
  return GetConsoleMode(h, &mode) != 0;
}

#include "tools.h"
#include <string.h>
#include <stdio.h>
#include <errno.h>
#include <stdlib.h>
#include <wchar.h>

int read_chunk(HANDLE h, char *buf, DWORD cap, DWORD *got) {
  if (ReadFile(h,buf,cap,got,NULL)) return 1;
  *got = 0;
  return GetLastError()==ERROR_BROKEN_PIPE || GetLastError()==ERROR_HANDLE_EOF;
}

int lr_open(LR *r, const char *path, IO *io) {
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

void lr_close(LR *r) { if (r->close_me && r->h != NULL) CloseHandle(r->h); }

int lr_line(LR *r, Sbuf *out) {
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
void flush_lines(IO *io, Sbuf *b) {
  if (b->len) io_write(io, b->p, b->len);
  b->len = 0;
}
void end_line(IO *io, Sbuf *b) {
  sbuf_addc(b, '\n');
  if (b->len >= 32768) flush_lines(io, b);
}

int need_file(IO *io, const char *tool, const char *path) {
  io_eprintf(io, "%s: %s: no such file\n", tool, path);
  return 1;
}

/* 把 BRE 翻译成现有 ERE 引擎可执行的模式（grep 默认 BRE）。 */
char *bre_to_ere(const char *p) {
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

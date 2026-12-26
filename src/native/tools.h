#pragma once
#include "sb.h"

/* A line has an explicit length. Preserve missing LF and CRLF in editing tools. */
typedef struct { HANDLE h; int close_me; char buf[65536]; size_t pos, len; int eof, newline, error; } LR;
int lr_open(LR *r, const char *path, IO *io);
int lr_line(LR *r, Sbuf *out);
void lr_close(LR *r);
int read_chunk(HANDLE h, char *buf, DWORD cap, DWORD *got);
void flush_lines(IO *io, Sbuf *b);
void end_line(IO *io, Sbuf *b);
int attrs_of(const char *path, DWORD *out);
int removal_target(const char *path);
int need_file(IO *io, const char *tool, const char *path);
char *bre_to_ere(const char *pattern);

/* find -exec and xargs pass argv directly. The caller owns argument strings.
 * Reserve space for the executable and quoting under the Win32 32K limit. */
#define TOOL_ARG_BYTES 24000
size_t tool_arg_cost(const char *v);
char *tool_replace(const char *src, const char *token, const char *value);
int tool_invoke(Shell *sh, IO *io, const char *tool, char **args, int n, int *code);

/* Tool entry points live in one file per tool family; the dispatch table is in utils.c. */
int u_grep(Shell *, char **, int, IO *);
int u_find(Shell *, char **, int, IO *);
int u_sed(Shell *, char **, int, IO *);
int u_xargs(Shell *, char **, int, IO *);
int u_sort(Shell *, char **, int, IO *);
int u_uniq(Shell *, char **, int, IO *);
int u_cut(Shell *, char **, int, IO *);
int u_tr(Shell *, char **, int, IO *);
int u_od(Shell *, char **, int, IO *);
int u_base64(Shell *, char **, int, IO *);

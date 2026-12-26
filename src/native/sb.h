/*
 * streambash native — a zero-dependency POSIX shell for Windows.
 *
 * Design constraints (see docs/streambash.md):
 *   · No Git for Windows / MSYS / Node runtime required. The binary talks directly to
 *     kernel32; when a Git Bash happens to be installed it is only used as a fallback
 *     for syntax this shell does not implement.
 *   · Cold start must sit next to cmd.exe: no login shell, no profile, no wrapper
 *     process, no DLLs beyond the Windows system libraries.
 *   · The parser keeps a quote mask per byte so expansion, field splitting and globbing
 *     stay byte-oriented and allocation-light (everything lives in one arena).
 */
#ifndef SB_H
#define SB_H

#define _WIN32_WINNT 0x0601
#define WIN32_LEAN_AND_MEAN
#include <windows.h>
#include <stddef.h>
#include <stdint.h>
#include <stdarg.h>

#define SB_VERSION "2.2.0"
#define SB_MAX_ARGS 8192
#define SB_READ_CHUNK 65536

typedef struct Shell Shell;

/* ------------------------------------------------------------------ arena */
void *sb_alloc(size_t n);
char *sb_strdup(const char *s);
char *sb_strndup(const char *s, size_t n);
char *sb_strfmt(const char *fmt, ...);

typedef struct { char *p; size_t len, cap; } Sbuf;
void sbuf_init(Sbuf *b);
void sbuf_add(Sbuf *b, const char *s, size_t n);
void sbuf_addc(Sbuf *b, char c);
void sbuf_adds(Sbuf *b, const char *s);
void sbuf_addf(Sbuf *b, const char *fmt, ...);
char *sbuf_take(Sbuf *b);

/* --------------------------------------------------------------- strings */
wchar_t *sb_wide(const char *s);
wchar_t *sb_wappend(const wchar_t *base, const wchar_t *tail);
char *sb_utf8(const wchar_t *w);
int sb_ci_eq(const char *a, const char *b);
int sb_ci_prefix(const char *s, const char *p);
int sb_eq(const char *a, const char *b);

/* -------------------------------------------------------------------- io */
typedef struct { HANDLE in, out, err; } IO;
void io_write(IO *io, const char *s, size_t n);
void io_writes(IO *io, const char *s);
void io_ewrite(IO *io, const char *s, size_t n);
void io_ewrites(IO *io, const char *s);
void io_printf(IO *io, const char *fmt, ...);
void io_eprintf(IO *io, const char *fmt, ...);
char *io_read_all(IO *io, size_t *len);
int io_is_console(IO *io);

/* -------------------------------------------------------------- word/AST */
/* Quote mask values.
 * Input side:  Q_NONE (unquoted), Q_SQ (single quoted / backslash escaped), Q_DQ (double quoted).
 * After expansion: Q_NONE literal (glob-eligible), Q_SQ protected (no split/glob),
 *                  Q_EXP result of an unquoted expansion (split + glob),
 *                  Q_BREAK hard field boundary ("$@" in double quotes). */
#define Q_NONE 0
#define Q_SQ 1
#define Q_DQ 2
#define Q_EXP 3
#define Q_BREAK 4
#define Q_EMPTY 5   /* 空字段占位（"$@" 中的空参数） */

typedef struct { char *s; unsigned char *q; size_t len; int quoted; } Word;

typedef enum {
  R_IN, R_OUT, R_APPEND, R_DUP_IN, R_DUP_OUT, R_HEREDOC, R_HERESTR, R_BOTH, R_BOTH_APPEND, R_RDWR,
  R_PROCFD   /* dup_fd: 0 = captured input, 1 = piped output */
} RedirKind;

typedef struct Redir {
  int fd;
  RedirKind kind;
  Word *target;
  int clobber;
  int dup_fd;
  char *hd;          /* heredoc/herestring body (already expanded for << ) */
  int hd_expand;
  struct Redir *next;
} Redir;

typedef struct Node Node;
typedef struct CaseClause { Word **pats; int npats; Node *body; int fall; } CaseClause;

typedef enum {
  N_SIMPLE, N_PIPE, N_AND, N_OR, N_SEQ, N_IF, N_WHILE, N_FOR, N_CFOR, N_ARITH, N_COND, N_ARR, N_TIME, N_CASE,
  N_SUBSHELL, N_GROUP, N_FUNC, N_NOT, N_BG, N_SELECT, N_COPROC
} NodeKind;

struct Node {
  NodeKind kind;
  Redir *redirs;
  char *stage; size_t stage_len; /* complete command, including outer delimiters */
  int pipe_err;
  int aux;                     /* while -> until, for -> no `in` list, etc. */
  char *src; size_t src_len;   /* raw source slice, used to re-exec subshells */
  union {
    struct { Word **argv; int argc; } simple;
    struct { Node *left, *right; } bin;
    struct { Node **items; int n; } seq;
    struct { Node *cond, *body, *els; } ifc;
    struct { Node *cond, *body; } loop;
    struct { char *var; Word **words; int nwords; Node *body; } forc;
    struct { char *init, *cond, *step; Node *body; } cfor;   /* C-style for ((...)) */
    struct { char *name; Word **words; int nwords; int append; } arr; /* a=(...) */
    struct { Word *subject; CaseClause *clauses; int nclauses; } casec;
    struct { Node *body; } grp;
    struct { char *name; Node *body; } func;
  } u;
};

/* ---------------------------------------------------------------- lexing */
typedef enum { TK_EOF, TK_WORD, TK_NL, TK_OP } TokKind;

typedef struct {
  TokKind kind;
  Word word;
  char op[4];
  int spaced;   /* blanks before the token (IO_NUMBER adjacency) */
  int line;
  size_t start, end;  /* byte offsets in the source */
} Token;

typedef struct LexSnapshot {
  size_t pos;
  int line;
  Token tok;
  int has_tok;
  /* heredoc 登记必须在回滚时一并恢复：函数定义前瞻会越过换行并消费正文，
   * 只回滚 pos 会让父 shell 把 heredoc 正文当命令执行（P0）。 */
  Redir *pending[16];
  int npending;
} LexSnapshot;

typedef struct Lexer {
  const char *src;
  size_t len, pos;
  int line;
  Token tok;
  int has_tok;
  Redir *pending[16];
  int npending;
  int at_line_start;
} Lexer;

void lex_init(Lexer *lx, const char *src, size_t len);
int lex_next(Lexer *lx, Token *out);
void lex_snapshot(Lexer *lx, LexSnapshot *snap);
void lex_restore(Lexer *lx, LexSnapshot *snap);
void lex_register_heredoc(Lexer *lx, Redir *r);
int lex_consume_heredocs(Lexer *lx);
size_t sb_skip_dollar(const char *s, size_t len, size_t i);
size_t sb_skip_backtick(const char *s, size_t len, size_t i);

/* --------------------------------------------------------------- parsing */
extern const char *sb_parse_error;
extern char sb_parse_error_buf[512];
extern int sb_parse_unsupported;

Node *sb_parse(const char *src, size_t len);
int sb_parse_ok(void);
void sb_parse_seterr(int line, const char *fmt, ...);
void sb_parse_set_unsupported(int line, const char *fmt, ...);

/* ------------------------------------------------------------- expansion */
typedef struct { char *v; unsigned char *m; size_t len; int keep; } Field;
typedef struct { Field *v; int n, cap; } FieldList;

void fields_init(FieldList *fl);
void field_push(FieldList *fl, char *v, unsigned char *m, size_t len, int keep);
void sb_expand_word(Shell *sh, const Word *w, FieldList *out);
char *sb_expand_plain(Shell *sh, const Word *w);          /* no split, no glob */
char *sb_expand_assign(Shell *sh, const Word *w);         /* 赋值/here-string：只展开，不切分不 glob */
char *sb_expand_pattern(Shell *sh, const Word *w);        /* no glob, quote removal */
char *sb_expand_heredoc(Shell *sh, const char *body);     /* $/` expansion only */
int sb_word_has_glob(const Word *w);
int sb_glob_match(const char *pat, const char *s, int ci);
int sb_glob_expand(Shell *sh, const char *pat, const unsigned char *mask, FieldList *out);

/* --------------------------------------------------------------- exec/os */
typedef struct Var { char *name; char *value; int exported; } Var;
typedef struct { char *name; char *value; int had; } LocalSave;
typedef struct Func { char *name; char *def_src; Node *body; Redir *redirs; } Func;
/* 只支持索引数组：a=(x y) / a[1]=v / ${a[1]} / ${a[@]}。 */
typedef struct SbArray { char *name; char **vals; int n, cap; } SbArray;

enum {
  SB_NOGLOB=1, SB_NOCLOBBER=2, SB_DOTGLOB=4, SB_NULLGLOB=8,
  SB_FAILGLOB=16, SB_NOCASEGLOB=32, SB_GLOBSTAR=64
};
int sb_option(Shell *,const char *,char,int,IO *);
int bi_set(Shell *,char **,int,IO *);
int bi_shopt(Shell *,char **,int,IO *);
int bi_getopts(Shell *,char **,int,IO *);
int bi_read(Shell *,char **,int,IO *);
int bi_mapfile(Shell *,char **,int,IO *);

struct Shell {
  unsigned flags;
  size_t option_offset;
  Var *vars; int nvars, vcap;
  SbArray *arrays; int narrays, acap;
  Func *funcs; int nfuncs, fcap;
  int last_status;
  int opt_e, opt_u, opt_x, opt_pipefail;
  int exit_requested, exit_code;
  int loop_break;          /* >0 break N 层；<0 continue |N| 层；0 无 */
  int loop_depth;
  int func_depth;
  int no_errexit, errexit_exempt;
  int func_return, has_return;
  /* 持久的 fd 表（`exec 3>f`）：0..2 是标准流，3..15 仅在 shell 内部可见。 */
  HANDLE pfd[16];
  int pfd_set[16];
  int pfd_owned[16];
  LocalSave *locals; int nlocals, lcap;
  char **pos; int npos;
  char *arg0;
  char *last_arg;          /* $_：上一条命令的最后一个参数 */
  char *trap_exit;         /* trap '...' EXIT */
  HANDLE job;
  ULONGLONG deadline;
  DWORD last_bg;
  DWORD jobs[128]; /* waitable background jobs, separate from pipeline stages */
  int njobs;
  int timed_out;
  int interactive;
  int no_fallback;
  int in_subshell;
  int inherit_fds;         /* subshell spawned from a pipeline: keep std handles */
  int cmdsub_status;       /* 最近一次命令替换/算术展开的状态（赋值命令用） */
};

int sb_exec_text(Shell *sh, const char *src, size_t len, IO *io);
int sb_exec_node(Shell *sh, Node *n, IO *io);
char *sb_capture(Shell *sh, const char *src, size_t len);

/* --------------------------------------------------------------- vars */
const char *sb_var_get(Shell *sh, const char *name);
void sb_var_set(Shell *sh, const char *name, const char *value, int exported);
void sb_var_unset(Shell *sh, const char *name);
/* 索引数组 API（值都归 arena 所有）。 */
void sb_array_set(Shell *sh, const char *name, int idx, const char *value);
char *sb_array_get(Shell *sh, const char *name, int idx);
int sb_array_len(Shell *sh, const char *name);
void sb_array_clear(Shell *sh, const char *name);
void sb_var_export(Shell *sh, const char *name, int on);
void sb_import_env(Shell *sh, wchar_t **envp, int count);
void sb_export_env(Shell *sh, Sbuf *out);
void sb_set_arg0(Shell *sh, const char *name);
void sb_set_pos(Shell *sh, char **argv, int argc);
void sb_sub_init(Shell *sh);
int sb_var_is_name(const char *s, size_t n);
int sb_locals_mark(Shell *sh);
void sb_locals_restore(Shell *sh, int mark);
char *sb_arith_value(Shell *sh, const char *expr);
char *sb_eval_arith_text(Shell *sh, const char *expr);

/* ------------------------------------------------------------- builtins */
int sb_builtin_p(Shell *sh, const char *name);
int sb_builtin_run(Shell *sh, const char *name, char **argv, int argc, IO *io);
int sb_util_p(const char *name);
int sb_util_run(Shell *sh, const char *name, char **argv, int argc, IO *io);

/* --------------------------------------------------------------- win32 */
const char *sb_path_entry_end(const char *p);
int sb_spawn_resolved(Shell *sh, char **argv, int argc, IO *io, const char *cwd, DWORD *pid, const char *resolved);
int sb_spawn(Shell *sh, char **argv, int argc, IO *io, const char *cwd, DWORD *pid);
int sb_wait(Shell *sh, DWORD pid, int *status);
HANDLE sb_take_proc_handle(DWORD pid);
void sb_kill_job(Shell *sh, int code);
int sb_expand_path(const char *posix, wchar_t *out, size_t cap);
int sb_expand_path_or(const char *posix, const char *base, wchar_t *out, size_t cap);
int sb_file_exists(const char *posix);
int sb_dir_exists(const char *posix);
long long sb_file_size(const char *posix);
int sb_file_readonly(const char *posix);
char *sb_resolve_command(Shell *sh, const char *name);
char *sb_find_git_bash(void);
int sb_is_bat(const char *path);
int sb_run_git_bash(Shell *sh, const char *script, char **args, int count, IO *io, int *status);
void sb_set_deadline(Shell *sh, DWORD ms);
int sb_expired(Shell *sh);
int sb_wait_handle(Shell *sh, HANDLE h, DWORD *code);
char *sb_getcwd(void);
int sb_chdir(const char *posix);
void sb_init_job(Shell *sh);
void sb_close_job(Shell *sh);
char *sb_self_path(void);

/* helpers shared by builtins/utils */
int sb_read_line(IO *io, Sbuf *line);              /* strips CR/LF, 1 complete, 2 unterminated, 0 EOF */
char *sb_getenv(const char *name);
int sb_write_file(const char *posix, const char *data, size_t len, int append);
char *sb_path_join(const char *a, const char *b);
const char *sb_base_name(const char *path);
char *sb_dir_name(const char *path);
typedef struct SbRegex SbRegex;
SbRegex *sb_regex_compile(const char *pattern, int icase);
int sb_regex_find(SbRegex *r, const char *s, size_t offset, int word, int full, size_t *so, size_t *eo);
int sb_word_byte(unsigned char c);
int sb_match_ere(const char *pat, const char *s, int icase);
int sb_match_ere_span(const char *pat, const char *s, int icase, size_t *so, size_t *eo);
int sb_path_is_dir(const char *posix);

/* ------------------------------------------------------------------ main */
extern IO SB_IO_STD;
void sb_fatal_usage(const char *msg);

#endif

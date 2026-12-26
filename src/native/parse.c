#include "sb.h"
#include <string.h>
#include <stdio.h>
#include <stdlib.h>

const char *sb_parse_error;
char sb_parse_error_buf[512];
int sb_parse_unsupported;

static int g_error_set;

void sb_parse_seterr(int line, const char *fmt, ...) {
  if (g_error_set) return;
  g_error_set = 1;
  va_list ap;
  va_start(ap, fmt);
  char msg[400];
  vsnprintf(msg, sizeof(msg), fmt, ap);
  va_end(ap);
  snprintf(sb_parse_error_buf, sizeof(sb_parse_error_buf), "line %d: %s", line, msg);
  sb_parse_error = sb_parse_error_buf;
}

void sb_parse_set_unsupported(int line, const char *fmt, ...) {
  if (g_error_set) return;
  g_error_set = 1;
  sb_parse_unsupported = 1;
  va_list ap;
  va_start(ap, fmt);
  char msg[400];
  vsnprintf(msg, sizeof(msg), fmt, ap);
  va_end(ap);
  snprintf(sb_parse_error_buf, sizeof(sb_parse_error_buf), "line %d: unsupported syntax: %s", line, msg);
  sb_parse_error = sb_parse_error_buf;
}

/* --------------------------------------------------------------- helpers */

typedef struct Parser {
  Lexer lx;
  Token cur;
  int has;
  const char *src;
  size_t len, last_end;
  int failed, debug, committed;
  Node *top;
} Parser;

typedef struct { LexSnapshot ls; Token tok; int has; size_t last_end; } PSnap;

static Token *cur(Parser *p) {
  if (!p->has) {
    if (!lex_next(&p->lx, &p->cur)) p->cur.kind = TK_EOF;
    p->has = 1;
    if (p->debug) {
      io_eprintf(&SB_IO_STD, "[tok] kind=%d op='%s' word='%.40s' len=%zu line=%d\n",
                 (int)p->cur.kind, p->cur.op, p->cur.word.s != NULL ? p->cur.word.s : "",
                 p->cur.word.len, p->cur.line);
    }
  }
  return &p->cur;
}

static void advance(Parser *p) {
  if (!p->has) cur(p);
  p->last_end = p->cur.end;
  p->has = 0;
}

static void p_snap(Parser *p, PSnap *s) {
  cur(p);
  lex_snapshot(&p->lx, &s->ls);
  s->tok = p->cur;
  s->has = p->has;
  s->last_end = p->last_end;
}

static void p_restore(Parser *p, PSnap *s) {
  lex_restore(&p->lx, &s->ls);
  p->cur = s->tok;
  p->has = s->has;
  p->last_end = s->last_end;
}

static int tok_is_op(Token *t, const char *op) {
  return t->kind == TK_OP && strcmp(t->op, op) == 0;
}

static int tok_is_word(Token *t, const char *w) {
  if (t->kind != TK_WORD) return 0;
  size_t n = strlen(w);
  if (t->word.len != n || memcmp(t->word.s, w, n) != 0) return 0;
  for (size_t i = 0; i < t->word.len; i++) {
    if (t->word.q[i] != Q_NONE) return 0;
  }
  return 1;
}

static int peek_op(Parser *p, const char *op) { return tok_is_op(cur(p), op); }
static int peek_word(Parser *p, const char *w) { return tok_is_word(cur(p), w); }

static int is_redir_op(const char *op) {
  return strcmp(op, "<") == 0 || strcmp(op, ">") == 0 || strcmp(op, ">>") == 0 ||
         strcmp(op, "<<") == 0 || strcmp(op, "<<-") == 0 || strcmp(op, "<<<") == 0 ||
         strcmp(op, "&>") == 0 || strcmp(op, "&>>") == 0 || strcmp(op, ">|") == 0 ||
         strcmp(op, ">&") == 0 || strcmp(op, "<&") == 0 || strcmp(op, "<>") == 0;
}

/* Line of the construct being parsed: every node records it for $LINENO. */
static int node_line = 1;

static Node *node_new(NodeKind k) {
  Node *n = (Node *)sb_alloc(sizeof(Node));
  n->kind = k;
  n->line = node_line;
  return n;
}

static Word *word_copy(const Word *w) {
  Word *c = (Word *)sb_alloc(sizeof(Word));
  *c = *w;
  return c;
}

static int word_all_digits(const Word *w) {
  if (w->len == 0 || w->len > 2) return 0;
  for (size_t i = 0; i < w->len; i++) {
    if (w->q[i] != Q_NONE || w->s[i] < '0' || w->s[i] > '9') return 0;
  }
  return 1;
}

/* ------------------------------------------------------------ stop tokens */
#define S_RPAREN (1u << 0)
#define S_RBRACE (1u << 1)
#define S_THEN   (1u << 2)
#define S_ELIF   (1u << 3)
#define S_ELSE   (1u << 4)
#define S_FI     (1u << 5)
#define S_DO     (1u << 6)
#define S_DONE   (1u << 7)
#define S_ESAC   (1u << 8)
#define S_DSEMI  (1u << 9)

static int at_stop(Parser *p, unsigned stop) {
  Token *t = cur(p);
  if (t->kind == TK_EOF) return 1;
  if (t->kind == TK_OP) {
    if (strcmp(t->op, ")") == 0 && (stop & S_RPAREN)) return 1;
    if ((strcmp(t->op, ";;") == 0 || strcmp(t->op, ";&") == 0 || strcmp(t->op, ";;&") == 0) &&
        (stop & S_DSEMI)) return 1;
    return 0;
  }
  if (t->kind != TK_WORD) return 0;
  if ((stop & S_RBRACE) && tok_is_word(t, "}")) return 1;
  if ((stop & S_THEN) && tok_is_word(t, "then")) return 1;
  if ((stop & S_ELIF) && tok_is_word(t, "elif")) return 1;
  if ((stop & S_ELSE) && tok_is_word(t, "else")) return 1;
  if ((stop & S_FI) && tok_is_word(t, "fi")) return 1;
  if ((stop & S_DO) && tok_is_word(t, "do")) return 1;
  if ((stop & S_DONE) && tok_is_word(t, "done")) return 1;
  if ((stop & S_ESAC) && tok_is_word(t, "esac")) return 1;
  return 0;
}

static int peek_nl(Parser *p) { return cur(p)->kind == TK_NL; }

static void skip_nl(Parser *p) {
  while (peek_nl(p)) advance(p);
}

static int expect_word(Parser *p, const char *w) {
  if (!peek_word(p, w)) {
    Token *t = cur(p);
    if (t->kind == TK_EOF) sb_parse_seterr(t->line, "expected '%s', found end of input", w);
    else if (t->kind == TK_WORD) sb_parse_seterr(t->line, "expected '%s', found '%s'", w, t->word.s);
    else if (t->kind == TK_NL) sb_parse_seterr(t->line, "expected '%s', found newline", w);
    else sb_parse_seterr(t->line, "expected '%s', found '%s'", w, t->op);
    p->failed = 1;
    return 0;
  }
  advance(p);
  return 1;
}

static int expect_op(Parser *p, const char *op) {
  if (!peek_op(p, op)) {
    Token *t = cur(p);
    if (t->kind == TK_EOF) sb_parse_seterr(t->line, "expected '%s', found end of input", op);
    else if (t->kind == TK_WORD) sb_parse_seterr(t->line, "expected '%s', found '%s'", op, t->word.s);
    else if (t->kind == TK_NL) sb_parse_seterr(t->line, "expected '%s', found newline", op);
    else sb_parse_seterr(t->line, "expected '%s', found '%s'", op, t->op);
    p->failed = 1;
    return 0;
  }
  advance(p);
  return 1;
}

/* -------------------------------------------------------------- commands */

static Node *parse_list(Parser *p, unsigned stop);
static Node *parse_command(Parser *p);

static int default_redir_fd(const char *op) {
  if (strcmp(op, "<") == 0 || strcmp(op, "<<") == 0 || strcmp(op, "<<-") == 0 ||
      strcmp(op, "<<<") == 0 || strcmp(op, "<&") == 0 || strcmp(op, "<>") == 0) return 0;
  return 1;
}

/* Parse one redirection.  `explicit_fd` is -1 unless an IO_NUMBER preceded it. */
static void parser_jump(Parser *p, size_t pos);
static int arith_scan_end(const char *s, size_t len, size_t start, size_t *end_out);
static int parse_redir(Parser *p, Redir **list, int explicit_fd) {
  Token *t = cur(p);
  char op[4];
  memcpy(op, t->op, sizeof(op));
  int line = t->line;
  advance(p);

  if (explicit_fd > 15) {
    sb_parse_set_unsupported(line, "file descriptor > 15 redirection");
    p->failed = 1;
    return 0;
  }
  Token *tw = cur(p);
  /* Accept both redirection targets (< <(...), > >(...)) and direct forms. */
  if ((!strcmp(op,"<") || !strcmp(op,">")) && tok_is_op(tw, op)) {
    advance(p);
    tw = cur(p);
    if (!tok_is_op(tw, "(") || tw->spaced) {
      sb_parse_seterr(line, "expected process substitution");
      p->failed = 1;
      return 0;
    }
  }
  if (tw->kind != TK_WORD) {
    if (tw->kind == TK_OP && strcmp(tw->op, "(") == 0) {
      /* Reuse the command substitution scanner for nested quotes, case and comments. */
      if (strcmp(op, "<") != 0 && strcmp(op, ">") != 0) {
        sb_parse_set_unsupported(line, "process substitution");
        p->failed = 1;
        return 0;
      }
      size_t inner_start = tw->end;
      size_t end = tw->spaced ? 0 : sb_skip_dollar(p->src, p->len, inner_start - 2);
      size_t eend = end ? end - 1 : 0;
      if (!end) {
        sb_parse_seterr(line, "process substitution: ')' not found");
        p->failed = 1;
        return 0;
      }
      Redir *pr = (Redir *)sb_alloc(sizeof(Redir));
      pr->kind = R_PROCFD;
      pr->dup_fd = op[0] == '>';
      pr->fd = explicit_fd >= 0 ? explicit_fd : pr->dup_fd;
      pr->hd = sb_strndup(p->src + inner_start, eend - inner_start);
      parser_jump(p, eend + 1);
      pr->next = *list;
      *list = pr;
      return 1;
    }
    sb_parse_seterr(line, "redirection '%s' needs a target", op);
    p->failed = 1;
    return 0;
  }

  Redir *r = (Redir *)sb_alloc(sizeof(Redir));
  r->fd = explicit_fd >= 0 ? explicit_fd : default_redir_fd(op);
  r->target = word_copy(&tw->word);
  /* Windows 原生句柄 0..15 由 shell 自己维护：0/1/2 是标准流，3..15 只在
   * 本 shell 内部（`exec 3>f` + `echo >&3`）有意义，不会传给外部进程。 */

  if (strcmp(op, "<") == 0) r->kind = R_IN;
  else if (strcmp(op, "<>") == 0) r->kind = R_RDWR;
  else if (strcmp(op, ">") == 0 || strcmp(op, ">|") == 0) {
    r->kind = R_OUT;
    r->clobber = op[1]=='|';
  }
  else if (strcmp(op, ">>") == 0) r->kind = R_APPEND;
  else if (strcmp(op, "&>") == 0) r->kind = R_BOTH;
  else if (strcmp(op, "&>>") == 0) r->kind = R_BOTH_APPEND;
  else if (strcmp(op, "<<") == 0 || strcmp(op, "<<-") == 0) {
    r->kind = R_HEREDOC;
    r->dup_fd = strcmp(op, "<<-") == 0 ? 1 : 0;
  } else if (strcmp(op, "<<<") == 0) r->kind = R_HERESTR;
  else if (strcmp(op, ">&") == 0) {
    if (word_all_digits(&tw->word)) {
      r->kind = R_DUP_OUT;
      r->dup_fd = strtol(tw->word.s, NULL, 10);
    } else if (tw->word.len == 1 && tw->word.s[0] == '-' && tw->word.q[0] == Q_NONE) {
      r->kind = R_DUP_OUT;
      r->dup_fd = -1;
    } else {
      r->kind = R_DUP_OUT;
      r->dup_fd = -2; /* expanded at execution time */
    }
  } else if (strcmp(op, "<&") == 0) {
    if (word_all_digits(&tw->word)) {
      r->kind = R_DUP_IN;
      r->dup_fd = strtol(tw->word.s, NULL, 10);
    } else if (tw->word.len == 1 && tw->word.s[0] == '-') {
      r->kind = R_DUP_IN;
      r->dup_fd = -1;
    } else {
      r->kind = R_DUP_IN;
      r->dup_fd = -2;
    }
  } else {
    sb_parse_seterr(line, "unknown redirection '%s'", op);
    p->failed = 1;
    return 0;
  }

  /* Register before any further lexer lookahead: the lexer fills heredoc bodies
   * when it reaches the end of the line. */
  if (r->kind == R_HEREDOC) lex_register_heredoc(&p->lx, r);

  advance(p);
  r->next = *list;
  *list = r;
  return 1;
}

/* Does the current WORD look like an IO_NUMBER directly followed by a redirect? */
static int io_number_ahead(Parser *p, int *fd) {
  Token *t = cur(p);
  if (t->kind != TK_WORD || !word_all_digits(&t->word)) return 0;
  PSnap snap;
  p_snap(p, &snap);
  advance(p);
  Token *nt = cur(p);
  int hit = nt->kind == TK_OP && nt->spaced == 0 && is_redir_op(nt->op);
  p_restore(p, &snap);
  if (!hit) return 0;
  *fd = strtol(t->word.s, NULL, 10);
  return 1;
}

/* {var}>file must be unquoted and adjacent to its operator. Leave
 * "{var}" >file and brace expansion as ordinary command arguments. */
static int named_redir(Parser *p, Redir **list) {
  Token *t = cur(p);
  Word *w = &t->word;
  if (t->kind != TK_WORD || w->quoted || w->len < 3 || w->s[0] != '{' ||
      w->s[w->len-1] != '}' || !sb_var_is_name(w->s+1, w->len-2) ||
      t->end >= p->len || !strchr("<>", p->src[t->end])) return 0;
  char *var = sb_strndup(w->s+1, w->len-2);
  advance(p);
  if (!parse_redir(p, list, -1)) return -1;
  (*list)->fd_var = var;
  return 1;
}

static void parse_redirs_loop(Parser *p, Node *n) {
  for (;;) {
    Token *t = cur(p);
    if (t->kind == TK_OP && is_redir_op(t->op)) {
      if (!parse_redir(p, &n->redirs, -1)) return;
      continue;
    }
    int named = named_redir(p, &n->redirs);
    if (named < 0) return;
    if (named) continue;
    int fd = 0;
    if (io_number_ahead(p, &fd)) {
      advance(p);
      if (!parse_redir(p, &n->redirs, fd)) return;
      continue;
    }
    break;
  }
}

/* `a=` / `a+=` 后面紧跟 `(` 是数组字面量。返回数组名和是否追加。 */
static int word_array_lit(const Word *w, char **name_out, int *append_out) {
  if (w->len < 2 || w->s[w->len - 1] != '=' || w->q[w->len - 1] != Q_NONE) return 0;
  size_t n = w->len - 1;
  int append = 0;
  if (n > 0 && w->s[n - 1] == '+' && w->q[n - 1] == Q_NONE) { append = 1; n--; }
  if (n == 0 || !sb_var_is_name(w->s, n)) return 0;
  for (size_t i = 0; i < w->len; i++) if (w->q[i] != Q_NONE) return 0;
  *name_out = sb_strndup(w->s, n);
  *append_out = append;
  return 1;
}

static void argv_add(Word ***v, int *n, int *cap, Word *w) {
  if (*n + 1 >= *cap) {
    *cap *= 2;
    Word **next = sb_alloc(sizeof(*next) * (size_t)*cap);
    memcpy(next, *v, sizeof(*next) * (size_t)*n);
    *v = next;
  }
  (*v)[(*n)++] = w;
}

static Node *parse_simple(Parser *p) {
  Node *n = node_new(N_SIMPLE);
  Redir **next_input = &n->u.simple.proc_args;
  Word **argv = (Word **)sb_alloc(sizeof(Word *) * 64);
  int argc = 0, cap = 64;
  for (;;) {
    Token *t = cur(p);
    if (t->kind == TK_OP && is_redir_op(t->op)) {
      /* Adjacent <( or >( starts a standalone argument after a command word. */
      if (argc && (tok_is_op(t, "<") || tok_is_op(t, ">")) &&
          t->end < p->len && p->src[t->end] == '(') {
        if (!t->spaced) {
          sb_parse_set_unsupported(t->line, "concatenated process argument");
          p->failed = 1;
          return NULL;
        }
        Redir *input = NULL;
        if (!parse_redir(p, &input, -1)) return NULL;
        if (p->last_end < p->len && !strchr(" \t\r\n;|&<>)", p->src[p->last_end])) {
          sb_parse_set_unsupported(t->line, "concatenated process argument");
          p->failed = 1;
          return NULL;
        }
        input->fd = argc;
        *next_input = input;
        next_input = &input->next;
        argv_add(&argv, &argc, &cap, sb_alloc(sizeof(Word)));
        continue;
      }
      if (!parse_redir(p, &n->redirs, -1)) return NULL;
      continue;
    }
    if (t->kind == TK_WORD) {
      int named = named_redir(p, &n->redirs);
      if (named < 0) return NULL;
      if (named) continue;
      int fd = 0;
      if (io_number_ahead(p, &fd)) {
        advance(p);
        if (!parse_redir(p, &n->redirs, fd)) return NULL;
        continue;
      }
      {
        char *aname = NULL;
        int aappend = 0;
        if (word_array_lit(&t->word, &aname, &aappend)) {
          PSnap snap;
          p_snap(p, &snap);
          advance(p);
          if (peek_op(p, "(")) {
            advance(p);
            Word **aw = (Word **)sb_alloc(sizeof(Word *) * 16);
            int an = 0, acap = 16;
            for (;;) {
              while (peek_nl(p)) advance(p);
              if (peek_op(p, ")")) break;
              Token *wt = cur(p);
              if (wt->kind != TK_WORD) {
                sb_parse_seterr(t->line, "array literal: expected a word or ')'");
                p->failed = 1;
                return NULL;
              }
              if (an + 1 >= acap) {
                Word **next = (Word **)sb_alloc(sizeof(Word *) * (size_t)acap * 2);
                memcpy(next, aw, sizeof(Word *) * (size_t)an);
                aw = next;
                acap *= 2;
              }
              aw[an++] = word_copy(&wt->word);
              advance(p);
            }
            if (!expect_op(p, ")")) return NULL;
            Node *arr = node_new(N_ARR);
            if (argc && strcmp(argv[0]->s,"declare") && strcmp(argv[0]->s,"typeset") &&
                strcmp(argv[0]->s,"local") && strcmp(argv[0]->s,"readonly") && strcmp(argv[0]->s,"export")) {
              sb_parse_seterr(t->line,"unexpected array assignment");
              p->failed=1;
              return NULL;
            }
            arr->u.arr.prefix=argv;
            arr->u.arr.nprefix=argc;
            arr->redirs=n->redirs;
            arr->u.arr.name = aname;
            arr->u.arr.words = aw;
            arr->u.arr.nwords = an;
            arr->u.arr.append = aappend;
            return arr;
          }
          p_restore(p, &snap);
        }
      }
      argv_add(&argv, &argc, &cap, word_copy(&t->word));
      advance(p);
      continue;
    }
    break;
  }
  if (argc == 0 && n->redirs == NULL) {
    Token *t = cur(p);
    sb_parse_seterr(t->line, "empty command");
    p->failed = 1;
    return NULL;
  }
  n->u.simple.argv = argv;
  n->u.simple.argc = argc;
  return n;
}

/* `if`/`elif` 共用：elif 是嵌套 if，但只能由最外层消费一次 `fi`。
 * 旧实现递归 parse_if 后在递归层已吃掉 fi，外层再 expect 必然 EOF。 */
static Node *parse_if_tail(Parser *p, int line);
static Node *parse_if_tail(Parser *p, int line) {
  Node *cond = parse_list(p, S_THEN);
  if (p->failed) return NULL;
  if (!expect_word(p, "then")) return NULL;
  Node *then_body = parse_list(p, S_ELIF | S_ELSE | S_FI);
  if (p->failed) return NULL;
  Node *els = NULL;
  if (peek_word(p, "elif")) {
    advance(p); /* elif：嵌套 if 链，`fi` 由最外层统一消费 */
    els = parse_if_tail(p, line);
    if (els == NULL) return NULL;
  } else if (peek_word(p, "else")) {
    advance(p);
    els = parse_list(p, S_FI);
    if (p->failed) return NULL;
  }
  (void)line;
  Node *n = node_new(N_IF);
  n->u.ifc.cond = cond;
  n->u.ifc.body = then_body;
  n->u.ifc.els = els;
  return n;
}

static Node *parse_if(Parser *p) {
  Token *t = cur(p);
  int line = t->line;
  advance(p); /* if */
  Node *n = parse_if_tail(p, line);
  if (n == NULL) return NULL;
  if (!expect_word(p, "fi")) return NULL;
  return n;
}

static Node *parse_loop(Parser *p, int until) {
  advance(p); /* while | until */
  Node *cond = parse_list(p, S_DO);
  if (p->failed) return NULL;
  if (!expect_word(p, "do")) return NULL;
  Node *body = parse_list(p, S_DONE);
  if (p->failed) return NULL;
  if (!expect_word(p, "done")) return NULL;
  Node *n = node_new(N_WHILE);
  n->aux = until;
  n->u.loop.cond = cond;
  n->u.loop.body = body;
  return n;
}

static int arith_scan_end(const char *s, size_t len, size_t start, size_t *end_out) {
  int depth = 0;
  size_t j = start;
  while (j < len) {
    char c = s[j];
    if (c == '\\' && j + 1 < len) { j += 2; continue; }
    if (c == '\'') {
      j++;
      while (j < len && s[j] != '\'') j++;
      if (j >= len) return 0;
      j++;
      continue;
    }
    if (c == '"') {
      j++;
      while (j < len) {
        if (s[j] == '\\' && j + 1 < len) { j += 2; continue; }
        if (s[j] == '"') { j++; break; }
        j++;
      }
      continue;
    }
    if (c == '(') { depth++; j++; continue; }
    if (c == ')') {
      if (depth > 0) { depth--; j++; continue; }
      if (j + 1 < len && s[j + 1] == ')') { *end_out = j; return 1; }
      j++;
      continue;
    }
    j++;
  }
  return 0;
}

static void parser_jump(Parser *p, size_t pos) {
  for (size_t k = p->lx.pos; k < pos && k < p->len; k++) {
    if (p->src[k] == '\n') p->lx.line++;
  }
  p->lx.pos = pos > p->len ? p->len : pos;
  p->has = 0;
  p->last_end = p->lx.pos;
  p->lx.at_line_start = 0;
}

static char *arith_trim_dup(const char *s, size_t n) {
  while (n > 0 && (s[0] == ' ' || s[0] == '\t' || s[0] == '\n')) { s++; n--; }
  while (n > 0 && (s[n - 1] == ' ' || s[n - 1] == '\t' || s[n - 1] == '\n')) n--;
  return sb_strndup(s, n);
}

static void split_cfor(const char *s, size_t n, char **out3) {
  int depth = 0, part = 0;
  size_t start = 0, i = 0;
  while (i < n) {
    char c = s[i];
    if (c == '\'' || c == '"') {
      char q = c;
      i++;
      while (i < n && s[i] != q) {
        if (s[i] == '\\' && i + 1 < n) i++;
        i++;
      }
      if (i < n) i++;
      continue;
    }
    if (c == '(') { depth++; i++; continue; }
    if (c == ')') { if (depth > 0) depth--; i++; continue; }
    if (c == ';' && depth == 0) {
      if (part < 2) out3[part++] = arith_trim_dup(s + start, i - start);
      start = i + 1;
    }
    i++;
  }
  if (part < 3) out3[part++] = arith_trim_dup(s + start, n - start);
  while (part < 3) out3[part++] = sb_strdup("");
}

static Node *parse_for(Parser *p, int menu) {
  Token *t = cur(p);
  int line = t->line;
  advance(p);
  /* C 风格：for ((init; cond; step)) — 没有循环变量名。 */
  if (!menu && peek_op(p, "(")) {
    advance(p);
    if (!peek_op(p, "(")) {
      sb_parse_seterr(line, "for: expected '(('");
      p->failed = 1;
      return NULL;
    }
    Token *t2 = cur(p);
    size_t expr_start = t2->end;
    advance(p);
    size_t eend = 0;
    if (!arith_scan_end(p->src, p->len, expr_start, &eend)) {
      sb_parse_seterr(line, "for: unterminated '((...))'");
      p->failed = 1;
      return NULL;
    }
    parser_jump(p, eend + 2);
    char *parts[3];
    split_cfor(p->src + expr_start, eend - expr_start, parts);
    while (peek_op(p, ";") || peek_nl(p)) advance(p);
    if (!expect_word(p, "do")) return NULL;
    Node *body = parse_list(p, S_DONE);
    if (p->failed) return NULL;
    if (!expect_word(p, "done")) return NULL;
    Node *n = node_new(N_CFOR);
    n->u.cfor.init = parts[0];
    n->u.cfor.cond = parts[1];
    n->u.cfor.step = parts[2];
    n->u.cfor.body = body;
    return n;
  }
  Token *name = cur(p);
  if (name->kind != TK_WORD || !sb_var_is_name(name->word.s, name->word.len)) {
    sb_parse_seterr(line, "for: expected a variable name");
    p->failed = 1;
    return NULL;
  }
  char *var = sb_strndup(name->word.s, name->word.len);
  advance(p);
  Node *n = node_new(menu ? N_SELECT : N_FOR);
  n->u.forc.var = var;
  Word **words = (Word **)sb_alloc(sizeof(Word *) * 64);
  int nwords = 0, cap = 64;
  if (peek_word(p, "in")) {
    advance(p);
    while (cur(p)->kind == TK_WORD) {
      if (nwords + 1 >= cap) {
        Word **next = (Word **)sb_alloc(sizeof(Word *) * (size_t)cap * 2);
        memcpy(next, words, sizeof(Word *) * (size_t)nwords);
        words = next;
        cap *= 2;
      }
      words[nwords++] = word_copy(&cur(p)->word);
      advance(p);
    }
  } else {
    n->aux = 1; /* no `in`: iterate positional parameters */
  }
  while (peek_op(p, ";") || peek_nl(p)) advance(p);
  if (!expect_word(p, "do")) return NULL;
  Node *body = parse_list(p, S_DONE);
  if (p->failed) return NULL;
  if (!expect_word(p, "done")) return NULL;
  n->u.forc.words = words;
  n->u.forc.nwords = nwords;
  n->u.forc.body = body;
  return n;
}

static Node *parse_case(Parser *p) {
  Token *t = cur(p);
  int line = t->line;
  advance(p);
  Token *subj = cur(p);
  if (subj->kind != TK_WORD) {
    sb_parse_seterr(line, "case: expected a word");
    p->failed = 1;
    return NULL;
  }
  Word *subject = word_copy(&subj->word);
  advance(p);
  skip_nl(p);
  if (!expect_word(p, "in")) return NULL;
  skip_nl(p);

  CaseClause *clauses = (CaseClause *)sb_alloc(sizeof(CaseClause) * 16);
  int nclauses = 0, cap = 16;
  for (;;) {
    skip_nl(p);
    while (peek_op(p, ";")) advance(p);
    if (peek_word(p, "esac")) break;
    if (cur(p)->kind == TK_EOF) {
      sb_parse_seterr(line, "case: 'esac' not found");
      p->failed = 1;
      return NULL;
    }
    if (nclauses + 1 >= cap) {
      CaseClause *next = (CaseClause *)sb_alloc(sizeof(CaseClause) * (size_t)cap * 2);
      memcpy(next, clauses, sizeof(CaseClause) * (size_t)nclauses);
      clauses = next;
      cap *= 2;
    }
    if (peek_op(p, "(")) advance(p);
    Word **pats = (Word **)sb_alloc(sizeof(Word *) * 32);
    int npats = 0, pcap = 32;
    for (;;) {
      Token *pt = cur(p);
      if (pt->kind != TK_WORD) {
        sb_parse_seterr(line, "case: expected a pattern");
        p->failed = 1;
        return NULL;
      }
      if (npats + 1 >= pcap) {
        Word **next = (Word **)sb_alloc(sizeof(Word *) * (size_t)pcap * 2);
        memcpy(next, pats, sizeof(Word *) * (size_t)npats);
        pats = next;
        pcap *= 2;
      }
      pats[npats++] = word_copy(&pt->word);
      advance(p);
      if (peek_op(p, "|")) { advance(p); continue; }
      break;
    }
    if (!expect_op(p, ")")) return NULL;
    Node *body = parse_list(p, S_DSEMI | S_ESAC);
    if (p->failed) return NULL;
    clauses[nclauses].pats = pats;
    clauses[nclauses].npats = npats;
    clauses[nclauses].body = body;
    clauses[nclauses].fall = 0;
    nclauses++;
    if (peek_op(p, ";;")) { advance(p); continue; }
    if (peek_op(p, ";&")) { clauses[nclauses - 1].fall = 1; advance(p); continue; }
    if (peek_op(p, ";;&")) { clauses[nclauses - 1].fall = 2; advance(p); continue; }
    skip_nl(p);
    if (peek_word(p, "esac")) break;
  }
  if (!expect_word(p, "esac")) return NULL;
  Node *n = node_new(N_CASE);
  n->u.casec.subject = subject;
  n->u.casec.clauses = clauses;
  n->u.casec.nclauses = nclauses;
  return n;
}

static Node *parse_group(Parser *p) {
  advance(p); /* { */
  Node *body = parse_list(p, S_RBRACE);
  if (p->failed) return NULL;
  if (!expect_word(p, "}")) return NULL;
  Node *n = node_new(N_GROUP);
  n->u.grp.body = body;
  return n;
}

static Node *parse_subshell(Parser *p) {
  Token *t = cur(p);
  int line = t->line;
  advance(p); /* ( */
  size_t inner_start = p->lx.pos;
  if (peek_op(p, "(")) {
    /* 算术命令 ((expr))：源码切片交给算术求值器，退出状态按 bash：
     * 结果非零 → 0，结果为零 → 1，语法错误 → 2。 */
    Token *t2 = cur(p);
    size_t expr_start = t2->end;
    advance(p);
    size_t eend = 0;
    if (!arith_scan_end(p->src, p->len, expr_start, &eend)) {
      sb_parse_seterr(line, "arithmetic command: unterminated '((...))'");
      p->failed = 1;
      return NULL;
    }
    parser_jump(p, eend + 2);
    Node *an = node_new(N_ARITH);
    an->src = sb_strndup(p->src + expr_start, eend - expr_start);
    an->src_len = eend - expr_start;
    return an;
  }
  Node *body = parse_list(p, S_RPAREN);
  if (p->failed) return NULL;
  size_t inner_end = cur(p)->start;
  if (!expect_op(p, ")")) return NULL;
  Node *n = node_new(N_SUBSHELL);
  n->u.grp.body = body;
  n->src = (char *)p->src + inner_start;
  n->src_len = inner_end > inner_start ? inner_end - inner_start : 0;
  return n;
}

static Node *parse_compound(Parser *p) {
  Token *t = cur(p);
  if (tok_is_word(t, "if")) return parse_if(p);
  if (tok_is_word(t, "while")) return parse_loop(p, 0);
  if (tok_is_word(t, "until")) return parse_loop(p, 1);
  if (tok_is_word(t, "for")) return parse_for(p, 0);
  if (tok_is_word(t, "select")) return parse_for(p, 1);
  if (tok_is_word(t, "case")) return parse_case(p);
  if (tok_is_word(t, "{")) return parse_group(p);
  if (tok_is_op(t, "(")) return parse_subshell(p);
  if (tok_is_word(t, "[[") ) {
    /* `[[ ... ]]`：把括号内的原文切片交给执行期的条件求值器。
     * 不能用普通命令解析：`==`、`=~`、`-f` 在 [[ ]] 里有独立语义，且两侧
     * 都不做字段切分与 glob。 */
    size_t start = t->end;
    size_t j = start;
    size_t eend = 0;
    int found = 0;
    while (j + 1 < p->len) {
      char c = p->src[j];
      if (c == '\\') { j += 2; continue; }
      if (c == '\'') {
        j++;
        while (j < p->len && p->src[j] != '\'') j++;
        if (j < p->len) j++;
        continue;
      }
      if (c == '"') {
        j++;
        while (j < p->len) {
          if (p->src[j] == '\\' && j + 1 < p->len) { j += 2; continue; }
          if (p->src[j] == '"') { j++; break; }
          j++;
        }
        continue;
      }
      if (c == ']' && p->src[j + 1] == ']' && (j == start || strchr(" \t\r\n;)", p->src[j-1]))) { eend = j; found = 1; break; }
      j++;
    }
    if (!found) {
      sb_parse_seterr(t->line, "conditional: ']]' not found");
      p->failed = 1;
      return NULL;
    }
    Node *cn = node_new(N_COND);
    cn->src = sb_strndup(p->src + start, eend - start);
    cn->src_len = eend - start;
    parser_jump(p, eend + 2);
    return cn;
  }
  if (tok_is_word(t, "time")) {
    advance(p);
    Node *inner = parse_command(p);
    if (inner == NULL) {
      if (!p->failed) {
        sb_parse_seterr(t->line, "time: expected a command");
        p->failed = 1;
      }
      return NULL;
    }
    Node *tn = node_new(N_TIME);
    tn->u.grp.body = inner;
    return tn;
  }
  if (tok_is_word(t, "coproc")) {
    sb_parse_set_unsupported(t->line, "'%s' reserved word", t->word.s);
    p->failed = 1;
    return NULL;
  }
  return NULL;
}

static Node *parse_command(Parser *p) {
  Token *t = cur(p);
  size_t start = t->start;
  node_line = t->line;
  Node *n = NULL;

  if (t->kind == TK_WORD) {
    /* function definition: NAME ( ) compound */
    int maybe_funcname = t->word.len > 0 && t->word.q[t->word.len - 1] == Q_NONE
      && t->word.s[t->word.len - 1] != '='; /* `b=()` 是数组，不是函数 */
    if (maybe_funcname && !tok_is_word(t, "function") && !tok_is_word(t, "if") && !tok_is_word(t, "while") &&
        !tok_is_word(t, "until") && !tok_is_word(t, "for") && !tok_is_word(t, "case") &&
        !tok_is_word(t, "{")) {
      PSnap snap;
      p_snap(p, &snap);
      Word name = p->cur.word;
      advance(p);
      if (peek_op(p, "(")) {
        advance(p);
        if (peek_op(p, ")")) {
          advance(p);
          Node *body = parse_compound(p);
          if (body == NULL) {
            if (p->failed) return NULL;
            sb_parse_seterr(t->line, "function '%s': expected a compound command body", name.s);
            p->failed = 1;
            return NULL;
          }
          Node *f = node_new(N_FUNC);
          f->u.func.name = sb_strndup(name.s, name.len);
          f->u.func.body = body;
          parse_redirs_loop(p, f);
          if (p->failed) return NULL;
          f->src = (char *)p->src + start;
          f->src_len = p->last_end > start ? p->last_end - start : 0;
          return f;
        }
        p_restore(p, &snap);
      } else {
        p_restore(p, &snap);
      }
    }

    if (tok_is_word(t, "function")) {
      int line = t->line;
      advance(p);
      Token *nt = cur(p);
      if (nt->kind != TK_WORD) {
        sb_parse_seterr(line, "function: expected a name");
        p->failed = 1;
        return NULL;
      }
      char *fname = sb_strndup(nt->word.s, nt->word.len);
      advance(p);
      if (peek_op(p, "(")) {
        advance(p);
        if (!expect_op(p, ")")) return NULL;
      }
      Node *body = parse_compound(p);
      if (body == NULL) {
        if (p->failed) return NULL;
        sb_parse_seterr(line, "function '%s': expected a body", fname);
        p->failed = 1;
        return NULL;
      }
      Node *f = node_new(N_FUNC);
      f->u.func.name = fname;
      f->u.func.body = body;
      f->src = (char *)p->src + start;
      f->src_len = p->last_end > start ? p->last_end - start : 0;
      return f;
    }

    n = parse_compound(p);
    if (p->failed) return NULL;
    if (n == NULL) n = parse_simple(p);
    if (p->failed) return NULL;
  } else if (t->kind == TK_OP) {
    if (is_redir_op(t->op)) {
      n = node_new(N_SIMPLE);
      n->u.simple.argv = NULL;
      n->u.simple.argc = 0;
      parse_redirs_loop(p, n);
      if (p->failed) return NULL;
      /* `>f echo hi`：前置重定向后仍是同一个简单命令。 */
      if (cur(p)->kind == TK_WORD) {
        Node *cmd = parse_simple(p);
        if (p->failed) return NULL;
        if (cmd != NULL) {
          if (n->redirs != NULL) {
            /* The list is stored in reverse source order. */
            Redir **tail = &cmd->redirs;
            while (*tail) tail = &(*tail)->next;
            *tail = n->redirs;
          }
          n = cmd;
        }
      }
    } else if (strcmp(t->op, "(") == 0) {
      n = parse_subshell(p);
      if (p->failed) return NULL;
    } else {
      sb_parse_seterr(t->line, "unexpected '%s'", t->op);
      p->failed = 1;
      return NULL;
    }
  } else if (t->kind == TK_EOF) {
    return NULL;
  } else {
    sb_parse_seterr(t->line, "unexpected newline");
    p->failed = 1;
    return NULL;
  }

  if (n == NULL) return NULL;
  parse_redirs_loop(p, n);
  if (p->failed) return NULL;

  n->stage = (char *)p->src + start;
  n->stage_len = p->last_end > start ? p->last_end - start : 0;
  if (n->src == NULL) {
    n->src = (char *)p->src + start;
    n->src_len = p->last_end > start ? p->last_end - start : 0;
  }
  return n;
}

static Node *parse_pipeline(Parser *p) {
  char *coproc = NULL;
  if (peek_word(p, "coproc")) {
    advance(p);
    coproc = "COPROC";
    if (cur(p)->kind == TK_WORD && sb_var_is_name(cur(p)->word.s, cur(p)->word.len)) {
      PSnap snap;
      p_snap(p, &snap);
      char *name = sb_strndup(cur(p)->word.s, cur(p)->word.len);
      advance(p);
      if (peek_word(p, "{") || peek_op(p, "(") || peek_word(p,"while") ||
          peek_word(p,"for") || peek_word(p,"if") || peek_word(p,"until") ||
          peek_word(p,"case") || peek_word(p,"select")) coproc = name;
      else p_restore(p, &snap);
    }
  }
  size_t start = cur(p)->start;
  int negate = 0;
  if (peek_word(p, "!")) { negate = 1; advance(p); skip_nl(p); }
  Node *left = parse_command(p);
  if (p->failed) return NULL;
  if (left == NULL) {
    Token *t = cur(p);
    sb_parse_seterr(t->line, "expected a command");
    p->failed = 1;
    return NULL;
  }
  while (peek_op(p, "|")) {
    Token *pipe = cur(p);
    advance(p);
    if (peek_op(p, "&") && cur(p)->spaced == 0) {
      advance(p);
      Node *stage = left->kind == N_PIPE ? left->u.bin.right : left;
      stage->pipe_err = 1;
    }
    skip_nl(p);
    Node *right = parse_command(p);
    if (p->failed) return NULL;
    if (right == NULL) {
      sb_parse_seterr(pipe->line, "expected a command after '|'");
      p->failed = 1;
      return NULL;
    }
    Node *n = node_new(N_PIPE);
    n->u.bin.left = left;
    n->u.bin.right = right;
    left = n;
  }
  if (negate) {
    Node *n = node_new(N_NOT);
    n->u.grp.body = left;
    left = n;
  }
  if (left->kind == N_NOT || left->kind == N_PIPE) {
    left->src = (char *)p->src + start;
    left->src_len = p->last_end - start;
  }
  if (coproc) {
    Node *c = node_new(N_COPROC);
    c->u.func.name = coproc;
    c->u.func.body = left;
    return c;
  }
  return left;
}

static Node *parse_and_or(Parser *p) {
  size_t start = cur(p)->start;
  Node *left = parse_pipeline(p);
  if (p->failed) return NULL;
  if (left == NULL) return NULL;
  for (;;) {
    Token *t = cur(p);
    int is_and = tok_is_op(t, "&&");
    int is_or = tok_is_op(t, "||");
    if (!is_and && !is_or) break;
    advance(p);
    skip_nl(p);
    Node *right = parse_pipeline(p);
    if (p->failed) return NULL;
    if (right == NULL) {
      sb_parse_seterr(t->line, "expected a command after '%s'", is_and ? "&&" : "||");
      p->failed = 1;
      return NULL;
    }
    Node *n = node_new(is_and ? N_AND : N_OR);
    n->src = (char *)p->src + start;
    n->src_len = p->last_end - start;
    n->u.bin.left = left;
    n->u.bin.right = right;
    left = n;
  }
  return left;
}

static void seq_push(Node *seq, Node *item) {
  /* Grow at powers of two. Copying all preceding nodes for every statement
   * retained a quadratic number of pointers in the script arena. */
  int n=seq->u.seq.n;
  if (!n || (n>=8 && !(n&(n-1)))) {
    Node **items=sb_alloc(sizeof(*items)*(n ? (size_t)n*2 : 8));
    if (n) memcpy(items,seq->u.seq.items,sizeof(*items)*(size_t)n);
    seq->u.seq.items=items;
  }
  seq->u.seq.items[seq->u.seq.n++]=item;
}

static Node *parse_list(Parser *p, unsigned stop) {
  Node *seq = node_new(N_SEQ);
  seq->u.seq.items = NULL;
  seq->u.seq.n = 0;
  if (!stop) p->top=seq;
  for (;;) {
    while (peek_nl(p) || peek_op(p, ";")) {
      if (!stop && peek_nl(p) && !sb_parse_error) {
        if (p->lx.ext_line && p->committed < seq->u.seq.n)
          seq->u.seq.items[p->committed]->ext_line = p->lx.ext_line;
        p->lx.ext_line=0;
        p->committed=seq->u.seq.n;
      }
      advance(p);
    }
    if (at_stop(p, stop)) break;
    Node *ao = parse_and_or(p);
    if (p->failed) return NULL;
    if (ao == NULL) break;
    if (!stop && seq->u.seq.n == p->committed) ao->logical_start = 1;
    if (peek_op(p, "&")) {
      advance(p);
      Node *bg = node_new(N_BG);
      bg->logical_start = ao->logical_start;
      bg->u.grp.body = ao;
      ao = bg;
      seq_push(seq, ao);
      /* bash 允许 `a & b`：`&` 之后同一行可以接下一个命令。 */
      Token *nt = cur(p);
      if (nt->kind == TK_WORD && !at_stop(p, stop)) continue;
      if (nt->kind == TK_OP && (strcmp(nt->op, "(") == 0 || strcmp(nt->op, "!") == 0)) continue;
    } else {
      seq_push(seq, ao);
    }
    Token *t = cur(p);
    if (t->kind == TK_EOF) break;
    if (t->kind == TK_NL || (t->kind == TK_OP && strcmp(t->op, ";") == 0)) continue;
    if (t->kind == TK_OP && (strcmp(t->op, ";;") == 0 || strcmp(t->op, ";&") == 0 || strcmp(t->op, ";;&") == 0)) {
      if (stop & S_DSEMI) break;
    }
    if (at_stop(p, stop)) break;
    if (t->kind == TK_OP) {
      sb_parse_seterr(t->line, "unexpected '%s'", t->op);
    } else if (t->kind == TK_WORD) {
      sb_parse_seterr(t->line, "unexpected '%s'", t->word.s);
    }
    p->failed = 1;
    return NULL;
  }
  if (!stop && p->lx.ext_line && p->committed < seq->u.seq.n)
    seq->u.seq.items[p->committed]->ext_line = p->lx.ext_line;
  return seq;
}

Node *sb_parse(const char *src, size_t len) {
  return sb_parse_script(src,len,NULL);
}

Node *sb_parse_script(const char *src, size_t len, Node **complete) {
  g_error_set = 0;
  sb_parse_error = NULL;
  sb_parse_unsupported = 0;
  sb_parse_error_buf[0] = 0;
  Parser p;
  memset(&p, 0, sizeof(p));
  lex_init(&p.lx, src, len);
  p.src = src;
  p.len = len;
  p.debug=sb_getenv("STREAMBASH_DEBUG_PARSE")!=NULL;
  Node *root = parse_list(&p, 0);
  /* A syntax error invalidates its entire logical line. A delegated script
   * must always run in one interpreter, with no preceding native effects. */
  if (complete && p.committed && !sb_parse_unsupported && (sb_parse_error || p.failed)) {
    p.top->u.seq.n=p.committed;
    *complete=p.top;
  }
  /* 词法错误（未闭合引号/${}/$() 等）必须让整脚本失败：lexer 只设置了
   * sb_parse_error 并返回 -1，旧实现继续拿到 EOF，导致残缺脚本被执行。 */
  if (sb_parse_error != NULL) return NULL;
  if (p.failed || root == NULL) {
    if (sb_parse_error == NULL) sb_parse_seterr(p.lx.line, "syntax error");
    return NULL;
  }
  Token *t = cur(&p);
  if (t->kind != TK_EOF) {
    if (t->kind == TK_OP) sb_parse_seterr(t->line, "unexpected '%s'", t->op);
    else if (t->kind == TK_WORD) sb_parse_seterr(t->line, "unexpected '%s'", t->word.s);
    else sb_parse_seterr(t->line, "unexpected input");
    return NULL;
  }
  return root;
}

int sb_parse_ok(void) { return sb_parse_error == NULL; }

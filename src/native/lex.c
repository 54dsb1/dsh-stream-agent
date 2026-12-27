#include "sb.h"
#include <string.h>
#include <stdio.h>

/* ------------------------------------------------------------------------
 * Word lexer.
 *
 * A word is stored as its final text plus one quote mask per byte:
 *   Q_NONE unquoted (expansions allowed, glob-eligible)
 *   Q_SQ   single quoted / backslash escaped (fully literal)
 *   Q_DQ   double quoted (expansions allowed, never split or globbed)
 *
 * Quotes themselves are not stored; their only trace is the mask.  Command
 * substitutions are kept verbatim (including the `$(`/`)` delimiters) so the
 * expander can re-parse them with a nested Lexer.
 * ------------------------------------------------------------------------ */

static void emit(Sbuf *t, Sbuf *m, char c, int q) {
  sbuf_add(t, &c, 1);
  char qc = (char)q;
  sbuf_add(m, &qc, 1);
}

static void emit_range(Sbuf *t, Sbuf *m, const char *s, size_t n, int q) {
  if (n == 0) return;
  sbuf_add(t, s, n);
  char buf[256];
  memset(buf, q, sizeof(buf));
  while (n > 0) {
    size_t take = n > sizeof(buf) ? sizeof(buf) : n;
    sbuf_add(m, buf, take);
    n -= take;
  }
}

/* Skip a single-quoted string starting at s[i] == '\''.  Returns index after the
 * closing quote, or 0 when unterminated. */
static size_t skip_squote(const char *s, size_t len, size_t i) {
  i++;
  while (i < len) {
    if (s[i] == '\'') return i + 1;
    i++;
  }
  return 0;
}

/* Skip a double-quoted string (s[i] == '"'), honouring backslash escapes and
 * nested command substitutions. */
static size_t skip_dquote(const char *s, size_t len, size_t i);

/* s[i] == '`' */
size_t sb_skip_backtick(const char *s, size_t len, size_t i) {
  i++;
  while (i < len) {
    if (s[i] == '\\' && i + 1 < len) { i += 2; continue; }
    if (s[i] == '`') return i + 1;
    i++;
  }
  return 0;
}

size_t sb_skip_dollar(const char *s, size_t len, size_t i);

static size_t skip_dquote(const char *s, size_t len, size_t i) {
  i++;
  while (i < len) {
    char c = s[i];
    if (c == '\\' && i + 1 < len) { i += 2; continue; }
    if (c == '"') return i + 1;
    if (c == '`') {
      size_t e = sb_skip_backtick(s, len, i);
      if (e == 0) return 0;
      i = e;
      continue;
    }
    if (c == '$') {
      size_t e = sb_skip_dollar(s, len, i);
      if (e == 0) return 0;
      i = e;
      continue;
    }
    i++;
  }
  return 0;
}

/* Only unquoted reserved words in command position start a case statement.
 * Treating "case" in printf arguments as grammar consumes the closing ')'. */
static int sub_keyword(const char *s, size_t left, const char *word) {
  size_t n = strlen(word);
  return left >= n && !memcmp(s, word, n)
    && (left == n || strchr(" \t\r\n;&|()", s[n]));
}

static size_t sub_command_prefix(const char *s, size_t left) {
  static const char *const prefixes[] = { "if", "then", "elif", "else", "while", "until", "do", "!", "{", "time" };
  for (size_t i = 0; i < sizeof(prefixes) / sizeof(*prefixes); i++)
    if (*s == *prefixes[i] && sub_keyword(s, left, prefixes[i])) return strlen(prefixes[i]);
  return 0;
}

/* Skip a dollar expansion or a process substitution starting at <( or >(. */
size_t sb_skip_dollar(const char *s, size_t len, size_t i) {
  if (i + 1 >= len) return i + 1;
  char n = s[i + 1];
  if (n == '{') {
    int depth = 1;
    size_t j = i + 2;
    while (j < len) {
      char c = s[j];
      if (c == '\\' && j + 1 < len) { j += 2; continue; }
      if (c == '\'') {
        size_t e = skip_squote(s, len, j);
        if (e == 0) return 0;
        j = e;
        continue;
      }
      if (c == '"') {
        size_t e = skip_dquote(s, len, j);
        if (e == 0) return 0;
        j = e;
        continue;
      }
      if (c == '$' && j + 1 < len && s[j + 1] == '{') { depth++; j += 2; continue; }
      if (c == '}') {
        depth--;
        j++;
        if (depth == 0) return j;
        continue;
      }
      j++;
    }
    return 0;
  }
  if (n == '(') {
    if (s[i] == '$' && i + 2 < len && s[i + 2] == '(') {
      int depth = 2;
      size_t j = i + 3;
      while (j < len) {
        char c = s[j];
        if (c == '\\' && j + 1 < len) { j += 2; continue; }
        if (c == '\'') { size_t e = skip_squote(s, len, j); if (e == 0) return 0; j = e; continue; }
        if (c == '"') { size_t e = skip_dquote(s, len, j); if (e == 0) return 0; j = e; continue; }
        if (c == '(') { depth++; j++; continue; }
        if (c == ')') { depth--; j++; if (depth == 0) return j; continue; }
        j++;
      }
      return 0;
    }
    int depth = 1;
    enum { SUBJECT, IN_WORD, PATTERN, ARM } phase[64];
    int case_depth = 0, case_level[64];
    int command_start = 1;
    size_t j = i + 2;
    while (j < len) {
      char c = s[j];
      if (c == ' ' || c == '\t' || c == '\r') { j++; continue; }
      int top = case_depth - 1;
      int in_case = top >= 0 && depth == case_level[top];
      if (c == '\n' || c == ';' || c == '|' || c == '&') {
        if (in_case && c == ';' && j+1 < len && (s[j+1] == ';' || s[j+1] == '&'))
          phase[top] = PATTERN;
        command_start = 1;
        j++;
        continue;
      }
      if (in_case && phase[top] == SUBJECT && c != '#') {
        phase[top] = IN_WORD;
        command_start = 0;
      } else if (in_case && phase[top] == IN_WORD && c == 'i'
                 && strchr(" \t\r\n", s[j-1]) && sub_keyword(s+j, len-j, "in")) {
        phase[top] = PATTERN;
        command_start = 1;
        j += 2;
        continue;
      }
      if (c == '\\' && j + 1 < len) {
        if (s[j+1] != '\n') command_start = 0;
        j += 2;
        continue;
      }
      if (command_start) {
        size_t prefix = (!in_case || phase[top] == ARM) ? sub_command_prefix(s + j, len - j) : 0;
        if (prefix) { j += prefix; continue; }
        if ((!in_case || phase[top] == ARM) && c == 'c' && sub_keyword(s + j, len - j, "case")
            && j + 4 < len && strchr(" \t\r\n", s[j+4])) {
          if (case_depth == 64) return 0;
          phase[case_depth] = SUBJECT;
          case_level[case_depth++] = depth;
          command_start = 0;
          j += 4;
          continue;
        }
        if (in_case && (phase[top] == PATTERN || phase[top] == ARM) && c == 'e'
            && sub_keyword(s + j, len - j, "esac")) {
          case_depth--;
          command_start = 0;
          j += 4;
          continue;
        }
      }
      if (in_case && phase[top] == PATTERN && command_start && c == '(') {
        command_start = 0;
        j++;
        continue;
      }
      command_start = 0;
      if (c == '\'') { size_t e = skip_squote(s, len, j); if (e == 0) return 0; j = e; continue; }
      if (c == '"') { size_t e = skip_dquote(s, len, j); if (e == 0) return 0; j = e; continue; }
      if (c == '`') { size_t e = sb_skip_backtick(s, len, j); if (e == 0) return 0; j = e; continue; }
      /* `#` at a word start opens a comment inside $(...) too. */
      if (c == '#' && (j == i + 2 || s[j - 1] == ' ' || s[j - 1] == '\t' || s[j - 1] == '\n'
          || s[j - 1] == ';' || s[j - 1] == '|' || s[j - 1] == '&' || s[j - 1] == '(')) {
        while (j < len && s[j] != '\n') j++;
        continue;
      }
      if (c == '(') { depth++; command_start = 1; j++; continue; }
      if (c == ')') {
        if (in_case && phase[top] == PATTERN) {
          phase[top] = ARM;
          command_start = 1;
          j++;
          continue;
        }
        depth--;
        j++;
        if (depth == 0) return j;
        continue;
      }
      j++;
    }
    return 0;
  }
  if (n == '\'') {
    /* $'...' ANSI-C quoting: the closing quote is found by skipping escapes. */
    size_t j = i + 2;
    while (j < len) {
      if (s[j] == '\\' && j + 1 < len) { j += 2; continue; }
      if (s[j] == '\'') return j + 1;
      j++;
    }
    return 0;
  }
  if (n == '"') {
    size_t e = skip_dquote(s, len, i + 1);
    return e;
  }
  if (n == '`') return sb_skip_backtick(s, len, i + 1);
  if ((n >= '0' && n <= '9') || n == '?' || n == '$' || n == '!' || n == '#' ||
      n == '@' || n == '*' || n == '-' || n == '_') {
    return i + 2;
  }
  if ((n >= 'A' && n <= 'Z') || (n >= 'a' && n <= 'z')) {
    size_t j = i + 2;
    while (j < len && ((s[j] >= 'A' && s[j] <= 'Z') || (s[j] >= 'a' && s[j] <= 'z') ||
                       (s[j] >= '0' && s[j] <= '9') || s[j] == '_')) j++;
    return j;
  }
  return i + 1;
}

/* Decode $'...' (ANSI-C quoting) at s+i.  Returns end index or 0. */
static size_t ansi_emit(Sbuf *t, Sbuf *m, const char *s, size_t len, size_t i) {
  size_t j = i + 2;
  while (j < len) {
    char c = s[j];
    if (c == '\'') return j + 1;
    if (c != '\\') { emit(t, m, c, Q_SQ); j++; continue; }
    j++;
    if (j >= len) break;
    char e = s[j++];
    switch (e) {
      case 'a': emit(t, m, '\a', Q_SQ); break;
      case 'b': emit(t, m, '\b', Q_SQ); break;
      case 'e': case 'E': emit(t, m, 27, Q_SQ); break;
      case 'f': emit(t, m, '\f', Q_SQ); break;
      case 'n': emit(t, m, '\n', Q_SQ); break;
      case 'r': emit(t, m, '\r', Q_SQ); break;
      case 't': emit(t, m, '\t', Q_SQ); break;
      case 'v': emit(t, m, '\v', Q_SQ); break;
      case '\\': emit(t, m, '\\', Q_SQ); break;
      case '\'': emit(t, m, '\'', Q_SQ); break;
      case '"': emit(t, m, '"', Q_SQ); break;
      case '?': emit(t, m, '?', Q_SQ); break;
      case 'x': {
        int v = 0, k = 0;
        while (k < 2 && j < len) {
          char h = s[j];
          int d = (h >= '0' && h <= '9') ? h - '0'
                : (h >= 'a' && h <= 'f') ? h - 'a' + 10
                : (h >= 'A' && h <= 'F') ? h - 'A' + 10 : -1;
          if (d < 0) break;
          v = v * 16 + d;
          j++; k++;
        }
        emit(t, m, (char)v, Q_SQ);
        break;
      }
      case '0': case '1': case '2': case '3': case '4':
      case '5': case '6': case '7': {
        int v = e - '0', k = 1;
        while (k < 3 && j < len && s[j] >= '0' && s[j] <= '7') { v = v * 8 + (s[j] - '0'); j++; k++; }
        emit(t, m, (char)v, Q_SQ);
        break;
      }
      case 'u': case 'U': {
        int max = e == 'u' ? 4 : 8;
        unsigned v = 0; int k = 0;
        while (k < max && j < len) {
          char h = s[j];
          int d = (h >= '0' && h <= '9') ? h - '0'
                : (h >= 'a' && h <= 'f') ? h - 'a' + 10
                : (h >= 'A' && h <= 'F') ? h - 'A' + 10 : -1;
          if (d < 0) break;
          v = v * 16 + (unsigned)d;
          j++; k++;
        }
        char buf[8];
        if (v < 0x80) { buf[0] = (char)v; emit_range(t, m, buf, 1, Q_SQ); }
        else if (v < 0x800) {
          buf[0] = (char)(0xC0 | (v >> 6));
          buf[1] = (char)(0x80 | (v & 0x3F));
          emit_range(t, m, buf, 2, Q_SQ);
        } else if (v < 0x10000) {
          buf[0] = (char)(0xE0 | (v >> 12));
          buf[1] = (char)(0x80 | ((v >> 6) & 0x3F));
          buf[2] = (char)(0x80 | (v & 0x3F));
          emit_range(t, m, buf, 3, Q_SQ);
        } else {
          buf[0] = (char)(0xF0 | (v >> 18));
          buf[1] = (char)(0x80 | ((v >> 12) & 0x3F));
          buf[2] = (char)(0x80 | ((v >> 6) & 0x3F));
          buf[3] = (char)(0x80 | (v & 0x3F));
          emit_range(t, m, buf, 4, Q_SQ);
        }
        break;
      }
      default: emit(t, m, e, Q_SQ); break;
    }
  }
  return 0;
}

static int is_blank(char c) { return c == ' ' || c == '\t'; }
static int is_opchar(char c) {
  return c == ';' || c == '&' || c == '|' || c == '(' || c == ')' || c == '<' || c == '>';
}

/* Conditional expressions lex with their own operator set: ( ) && || < >,
 * plus the stray & ; | that bash reports as errors. After =~ one word is a
 * regular expression, so ( ) < > join the word until whitespace. */
static int cond_break(Lexer *lx, char c, char next, int parens) {
  if (c == ';' || c == '&') return 1;
  if (c == '|') return next == '|';
  if (c == '<' || c == '>') return lx->cond != 2;
  if (lx->cond != 2) return 1;
  if (c == ')') return lx->cond_paren > 0 && parens <= 0;
  return 0;
}

static int cond_op_len(const char *s, size_t left) {
  if (left >= 2 && ((s[0] == '&' && s[1] == '&') || (s[0] == '|' && s[1] == '|'))) return 2;
  return 1;
}

static int op_len(const char *s, size_t left) {
  if (left >= 3) {
    if (strncmp(s, "<<<", 3) == 0) return 3;
    if (strncmp(s, "<<-", 3) == 0) return 3;
    if (strncmp(s, "&>>", 3) == 0) return 3;
    if (strncmp(s, ";;&", 3) == 0) return 3;
  }
  if (left >= 2) {
    if (strncmp(s, "&&", 2) == 0) return 2;
    if (strncmp(s, "||", 2) == 0) return 2;
    if (strncmp(s, ";;", 2) == 0) return 2;
    if (strncmp(s, ";&", 2) == 0) return 2;
    if (strncmp(s, ">>", 2) == 0) return 2;
    if (strncmp(s, ">&", 2) == 0) return 2;
    if (strncmp(s, "<&", 2) == 0) return 2;
    if (strncmp(s, "&>", 2) == 0) return 2;
    if (strncmp(s, ">|", 2) == 0) return 2;
    if (strncmp(s, "<<", 2) == 0) return 2;
    if (strncmp(s, "<>", 2) == 0) return 2;
  }
  return 1;
}

/* Lex one word.  Returns 1 when a word was produced, 0 at end/operator. */
static int scan_word(Lexer *lx, const char *s, size_t len, Word *out) {
  Sbuf t, m;
  sbuf_init(&t);
  sbuf_init(&m);
  int dq = 0;
  int quoted = 0;
  int parens = 0, ext = 0;
  while (lx->pos < len) {
    char c = s[lx->pos];
    if (dq) {
      if (c == '"') { lx->pos++; dq = 0; continue; }
      if (c == '\\') {
        if (lx->pos + 1 >= len) { lx->pos++; continue; }
        char n = s[lx->pos + 1];
        if (n == '\n') { lx->pos += 2; lx->line++; continue; }
        if (n == '$' || n == '`' || n == '"' || n == '\\') {
          /* 转义后的字符按字面量处理（Q_SQ）：`"\$X"` 不能展开 X。 */
          emit(&t, &m, n, Q_SQ);
          lx->pos += 2;
          continue;
        }
        emit(&t, &m, '\\', Q_DQ);
        lx->pos++;
        continue;
      }
      if (c == '`') {
        size_t e = sb_skip_backtick(s, len, lx->pos);
        if (e == 0) { sb_parse_seterr(lx->line, "unterminated backquote"); goto fail; }
        emit_range(&t, &m, s + lx->pos, e - lx->pos, Q_DQ);
        lx->pos = e;
        continue;
      }
      if (c == '$') {
        /* 双引号内 `$"` / `$'` 不是 locale / ANSI-C 引用：$ 按字面量。
         * `echo "x$"` 必须是 x$；旧实现把收尾的 " 当成 $(...) 的开头，
         * 一路吞到下一行。 */
        if (lx->pos + 1 < len && (s[lx->pos + 1] == '"' || s[lx->pos + 1] == '\'')) {
          emit(&t, &m, '$', Q_DQ);
          lx->pos++;
          continue;
        }
        size_t e = sb_skip_dollar(s, len, lx->pos);
        if (e == 0) { sb_parse_seterr(lx->line, "unterminated ${...} or $(...)"); goto fail; }
        /* `"$x"b`: the quote ends the name. The decoded word drops quotes, so
         * emit the braced form and keep the boundary. */
        char n1 = s[lx->pos + 1];
        if (((n1 >= 'A' && n1 <= 'Z') || (n1 >= 'a' && n1 <= 'z') || n1 == '_') && e < len && s[e] == '"') {
          emit(&t, &m, '$', Q_DQ);
          emit(&t, &m, '{', Q_DQ);
          emit_range(&t, &m, s + lx->pos + 1, e - lx->pos - 1, Q_DQ);
          emit(&t, &m, '}', Q_DQ);
          lx->pos = e;
          continue;
        }
        emit_range(&t, &m, s + lx->pos, e - lx->pos, Q_DQ);
        lx->pos = e;
        continue;
      }
      if (c == '\n') lx->line++;
      emit(&t, &m, c, Q_DQ);
      lx->pos++;
      continue;
    }
    /* Keep extended alternation inside one word, including nested groups.
     * Quotes and dollar substitutions still follow the ordinary word rules. */
    if (lx->cond != 2 && c=='(' && t.len && m.p[t.len-1]==Q_NONE &&
        strchr("@?+*!",t.p[t.len-1])) {
      if (++ext>64) { sb_parse_seterr(lx->line,"extended pattern too deeply nested"); goto fail; }
      if (!lx->cond) lx->ext_line=lx->line;
      emit(&t,&m,c,Q_NONE);
      lx->pos++;
      continue;
    }
    if (ext && c=='[') {
      size_t j=lx->pos+1;
      if (j<len && (s[j]=='!' || s[j]=='^')) j++;
      if (j<len && s[j]==']') j++;
      while (j<len && s[j]!=']' && s[j]!='\n' && s[j]!='$' && s[j]!='\''
             && s[j]!='"' && s[j]!='\\') j++;
      if (j<len && s[j]==']') {
        emit_range(&t,&m,s+lx->pos,j+1-lx->pos,Q_NONE);
        lx->pos=j+1;
        continue;
      }
    }
    if (ext && (is_opchar(c) || is_blank(c) || c=='\n')) {
      if (c==')') ext--;
      if (c=='\n') lx->line++;
      emit(&t,&m,c,Q_NONE);
      lx->pos++;
      continue;
    }
    if (lx->cond && is_opchar(c)) {
      if (cond_break(lx, c, lx->pos + 1 < len ? s[lx->pos + 1] : 0, parens)) break;
      if (c == '(') parens++;
      else if (c == ')') parens--;
      emit(&t, &m, c, Q_NONE);
      lx->pos++;
      continue;
    }
    if (is_blank(c) || c == '\n' || c == '\r' || is_opchar(c)) break;
    if (c == '\'') {
      quoted = 1;
      size_t e = skip_squote(s, len, lx->pos);
      if (e == 0) { sb_parse_seterr(lx->line, "unterminated single quote"); goto fail; }
      for (size_t j = lx->pos + 1; j + 1 < e; j++) {
        if (s[j] == '\n') lx->line++;
        emit(&t, &m, s[j], Q_SQ);
      }
      lx->pos = e;
      continue;
    }
    if (c == '"') { dq = 1; quoted = 1; lx->pos++; continue; }
    if (c == '\\') {
      quoted = 1;
      if (lx->pos + 1 >= len) { lx->pos++; continue; }
      char n = s[lx->pos + 1];
      if (n == '\n') { lx->pos += 2; lx->line++; continue; }
      emit(&t, &m, n, Q_SQ);
      lx->pos += 2;
      continue;
    }
    if (c == '`') {
      size_t e = sb_skip_backtick(s, len, lx->pos);
      if (e == 0) { sb_parse_seterr(lx->line, "unterminated backquote"); goto fail; }
      emit_range(&t, &m, s + lx->pos, e - lx->pos, Q_NONE);
      lx->pos = e;
      continue;
    }
    if (c == '$') {
      if (lx->pos + 1 < len && s[lx->pos + 1] == '\'') {
        size_t e = ansi_emit(&t, &m, s, len, lx->pos);
        if (e == 0) { sb_parse_seterr(lx->line, "unterminated $'...' string"); goto fail; }
        lx->pos = e;
        continue;
      }
      size_t e = sb_skip_dollar(s, len, lx->pos);
      if (e == 0) { sb_parse_seterr(lx->line, "unterminated ${...} or $(...)"); goto fail; }
      emit_range(&t, &m, s + lx->pos, e - lx->pos, Q_NONE);
      lx->pos = e;
      continue;
    }
    emit(&t, &m, c, Q_NONE);
    lx->pos++;
  }
  if (ext) { sb_parse_seterr(lx->line, "unterminated extended pattern"); goto fail; }
  if (dq) {
    sb_parse_seterr(lx->line, "unterminated double quote");
    goto fail;
  }
  if (t.len == 0 && !quoted) {
    free(t.p); free(m.p);
    return 0;
  }
  out->len = t.len;
  out->quoted = quoted;
  out->s = sbuf_take(&t);
  unsigned char *q = (unsigned char *)sb_alloc(m.len + 1);
  memcpy(q, m.p, m.len);
  q[m.len] = 0;
  out->q = q;
  free(m.p);
  return 1;

fail:
  free(t.p);
  free(m.p);
  return -1;
}

int sb_lex_base = 1;   /* first line number of the next nested parse (eval, --sub) */

void lex_init(Lexer *lx, const char *src, size_t len) {
  memset(lx, 0, sizeof(*lx));
  lx->src = src;
  lx->len = len;
  lx->line = sb_lex_base;
  sb_lex_base = 1;
  lx->at_line_start = 1;
}

void lex_snapshot(Lexer *lx, LexSnapshot *snap) {
  snap->pos = lx->pos;
  snap->line = lx->line;
  snap->tok = lx->tok;
  snap->has_tok = lx->has_tok;
  snap->npending = lx->npending;
  for (int i = 0; i < lx->npending; i++) snap->pending[i] = lx->pending[i];
}

void lex_restore(Lexer *lx, LexSnapshot *snap) {
  lx->pos = snap->pos;
  lx->line = snap->line;
  lx->tok = snap->tok;
  lx->has_tok = snap->has_tok;
  lx->npending = snap->npending;
  for (int i = 0; i < lx->npending; i++) lx->pending[i] = snap->pending[i];
}

void lex_register_heredoc(Lexer *lx, Redir *r) {
  if (lx->npending < (int)(sizeof(lx->pending) / sizeof(lx->pending[0]))) {
    lx->pending[lx->npending++] = r;
  }
}

static int heredoc_delim_quoted(const Word *w) {
  for (size_t i = 0; i < w->len; i++) {
    if (w->q[i] != Q_NONE) return 1;
  }
  return 0;
}

/* Read heredoc bodies for the redirects registered on the line we just ended. */
int lex_consume_heredocs(Lexer *lx) {
  if (lx->npending == 0) return 1;
  const char *s = lx->src;
  size_t len = lx->len;
  for (int k = 0; k < lx->npending; k++) {
    Redir *r = lx->pending[k];
    const char *delim = r->target != NULL ? r->target->s : "";
    size_t dlen = strlen(delim);
    int strip_tabs = 0;
    /* r->dup_fd carries the <<- flag (set by the parser). */
    strip_tabs = r->dup_fd == 1;
    r->hd_expand = !heredoc_delim_quoted(r->target);
    Sbuf body;
    sbuf_init(&body);
    int closed = 0;
    while (lx->pos < len) {
      size_t start = lx->pos;
      size_t e = start;
      while (e < len && s[e] != '\n') e++;
      size_t line_end = e;
      if (line_end > start && s[line_end - 1] == '\r') line_end--;
      size_t cmp_start = start;
      if (strip_tabs) {
        while (cmp_start < line_end && s[cmp_start] == '\t') cmp_start++;
      }
      if (line_end - cmp_start == dlen && memcmp(s + cmp_start, delim, dlen) == 0) {
        closed = 1;
        lx->pos = e < len ? e + 1 : e;
        break;
      }
      if (strip_tabs) {
        while (start < line_end && s[start] == '\t') start++;
      }
      sbuf_add(&body, s + start, line_end - start);
      sbuf_addc(&body, '\n');
      lx->pos = e < len ? e + 1 : e;
      lx->line++;
    }
    if (!closed) {
      sb_parse_seterr(lx->line, "heredoc delimiter '%s' not found", delim);
      free(body.p);
      return 0;
    }
    r->hd = sbuf_take(&body);
  }
  lx->npending = 0;
  return 1;
}

int lex_next(Lexer *lx, Token *out) {
  const char *s = lx->src;
  size_t len = lx->len;
  for (;;) {
    int spaced = 0;
    while (lx->pos < len) {
      char c = s[lx->pos];
      if (is_blank(c)) { lx->pos++; spaced = 1; continue; }
      if (c == '\\' && lx->pos + 1 < len && s[lx->pos + 1] == '\n') {
        lx->pos += 2; lx->line++; spaced = 1; continue;
      }
      if (c == '\r' && lx->pos + 1 < len && s[lx->pos + 1] == '\n') { lx->pos++; continue; }
      break;
    }
    if (lx->pos >= len) {
      if (lx->npending > 0 && !lex_consume_heredocs(lx)) {
        out->kind = TK_EOF;
        return 0;
      }
      memset(out, 0, sizeof(*out));
      out->kind = TK_EOF;
      out->line = lx->line;
      return 0;
    }
    char c = s[lx->pos];
    if (c == '\n') {
      size_t tok_start = lx->pos;
      lx->pos++;
      lx->line++;
      memset(out, 0, sizeof(*out));
      out->kind = TK_NL;
      out->line = lx->line - 1;
      out->spaced = spaced;
      out->start = tok_start;
      out->end = lx->pos;
      if (lx->npending > 0 && !lex_consume_heredocs(lx)) return 0;
      return 1;
    }
    if (c == '#' && lx->cond != 2) {
      /* Comment: only meaningful at the start of a word. */
      while (lx->pos < len && s[lx->pos] != '\n') lx->pos++;
      continue;
    }
    if (is_opchar(c) && lx->cond != 2) {
      size_t tok_start = lx->pos;
      int n = lx->cond ? cond_op_len(s + lx->pos, len - lx->pos) : op_len(s + lx->pos, len - lx->pos);
      char op[4] = {0};
      memcpy(op, s + lx->pos, (size_t)n);
      lx->pos += (size_t)n;
      memset(out, 0, sizeof(*out));
      out->kind = TK_OP;
      memcpy(out->op, op, sizeof(op));
      out->spaced = spaced;
      out->line = lx->line;
      out->start = tok_start;
      out->end = lx->pos;
      return 1;
    }
    size_t tok_start = lx->pos;
    memset(out, 0, sizeof(*out));
    int got = scan_word(lx, s, len, &out->word);
    if (got < 0) {
      out->kind = TK_EOF;
      return 0;
    }
    if (got == 0) {
      /* Should not happen: a word never starts with a separator here. */
      lx->pos++;
      continue;
    }
    out->kind = TK_WORD;
    out->spaced = spaced;
    out->line = lx->line;
    out->start = tok_start;
    out->end = lx->pos;
    if (lx->cond == 2) lx->cond = 1;
    return 1;
  }
}

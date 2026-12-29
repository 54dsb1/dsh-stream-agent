#include "sb.h"
#include <limits.h>
#include <string.h>
#include <stdio.h>
#include <stdlib.h>
#include <wctype.h>

/* ------------------------------------------------------------------------
 * Word expansion: parameter expansion, command substitution, arithmetic,
 * tilde expansion, field splitting and pathname expansion.
 *
 * The quote mask travels with every byte so that "quoted" characters stay
 * protected from splitting/globbing while expansion results do not.
 * ------------------------------------------------------------------------ */

extern int sb_expand_ambiguous;

static void expand_raw(Shell *sh, const char *s, size_t n, const unsigned char *q,
                       Sbuf *out, Sbuf *mask, int outer_quoted);

static void put(Sbuf *out, Sbuf *mask, const char *s, size_t n, int q) {
  if (n == 0) return;
  sbuf_add(out, s, n);
  char buf[256];
  memset(buf, q, sizeof(buf));
  while (n > 0) {
    size_t take = n > sizeof(buf) ? sizeof(buf) : n;
    sbuf_add(mask, buf, take);
    n -= take;
  }
}

static void putc_m(Sbuf *out, Sbuf *mask, char c, int q) { put(out, mask, &c, 1, q); }

static const char *ifs_chars(Shell *sh) {
  const char *ifs = sb_var_get(sh, "IFS");
  return ifs != NULL ? ifs : " \t\n";
}

/* ------------------------------------------------------------ arithmetic */

typedef struct { Shell *sh; const char *s; size_t i, n; int err, depth, skip; } Arith;

static long long arith_expr(Arith *a);

static void ar_ws(Arith *a) {
  while (a->i < a->n) {
    char c = a->s[a->i];
    if (c == ' ' || c == '\t' || c == '\n' || c == '\r') { a->i++; continue; }
    break;
  }
}

static int ar_take(Arith *a, const char *op) {
  ar_ws(a);
  size_t l = strlen(op);
  if (a->i + l <= a->n && memcmp(a->s + a->i, op, l) == 0) {
    a->i += l;
    return 1;
  }
  return 0;
}

static int ar_ident(Arith *a, char **name) {
  ar_ws(a);
  size_t st = a->i;
  if (st >= a->n) return 0;
  char c = a->s[st];
  if (!((c >= 'A' && c <= 'Z') || (c >= 'a' && c <= 'z') || c == '_')) return 0;
  size_t j = st + 1;
  while (j < a->n && ((a->s[j] >= 'A' && a->s[j] <= 'Z') || (a->s[j] >= 'a' && a->s[j] <= 'z') ||
                      (a->s[j] >= '0' && a->s[j] <= '9') || a->s[j] == '_')) j++;
  *name = sb_strndup(a->s + st, j - st);
  a->i = j;
  return 1;
}

static long long ar_var_value(Arith *a, const char *name) {
  if (a->skip) return 0;
  const char *val = sb_var_get(a->sh, name);
  if (val == NULL || val[0] == 0) return 0;
  if (a->depth > 8) { a->err = 1; return 0; }
  Arith sub = {0};
  sub.sh = a->sh;
  sub.s = sb_strdup(val);
  sub.i = 0;
  sub.n = strlen(val);
  sub.err = 0;
  sub.depth = a->depth + 1;
  long long v = arith_expr(&sub);
  ar_ws(&sub);
  if (sub.err || sub.i != sub.n) a->err = 1;
  return v;
}

static void ar_var_store(Arith *a, const char *name, long long v) {
  if (a->skip) return;
  if (sb_assign(a->sh,name,sb_strfmt("%lld",v),-1)) a->err=1;
}

static long long ar_primary(Arith *a) {
  ar_ws(a);
  if (a->i >= a->n) { a->err = 1; return 0; }
  char c = a->s[a->i];
  if (c == '(') {
    a->i++;
    long long v = arith_expr(a);
    ar_ws(a);
    if (a->i < a->n && a->s[a->i] == ')') a->i++;
    else a->err = 1;
    return v;
  }
  if (c == '!' ) { a->i++; return !ar_primary(a); }
  if (c == '~') { a->i++; return ~ar_primary(a); }
  /* 前缀 ++/--：对变量做自增/自减并返回新值。 */
  if ((c == '+' || c == '-') && a->i + 1 < a->n && a->s[a->i + 1] == c) {
    a->i += 2;
    char *name = NULL;
    if (!ar_ident(a, &name)) { a->err = 1; return 0; }
    long long v = ar_var_value(a, name) + (c == '+' ? 1 : -1);
    ar_var_store(a, name, v);
    return v;
  }
  if (c == '-') { a->i++; return -ar_primary(a); }
  if (c == '+') { a->i++; return ar_primary(a); }
  if (c >= '0' && c <= '9') {
    size_t st = a->i;
    while (a->i < a->n) {
      char d = a->s[a->i];
      if ((d >= '0' && d <= '9') || (d >= 'a' && d <= 'z') || (d >= 'A' && d <= 'Z') ||
          d == '@' || d == '_') a->i++;
      else break;
    }
    /* base#number（2..64，数字映射 0-9a-zA-Z@_）。 */
    if (a->i < a->n && a->s[a->i] == '#') {
      long long base = 0;
      for (size_t k = st; k < a->i; k++) {
        char d = a->s[k];
        if (d < '0' || d > '9') { a->err = 1; return 0; }
        base = base * 10 + (d - '0');
        if (base > 64) { a->err = 1; return 0; }
      }
      if (base < 2) { a->err = 1; return 0; }
      a->i++;
      long long v = 0;
      int any = 0;
      while (a->i < a->n) {
        char d = a->s[a->i];
        int dv;
        if (d >= '0' && d <= '9') dv = d - '0';
        else if (d >= 'a' && d <= 'z') dv = d - 'a' + 10;
        else if (d >= 'A' && d <= 'Z') dv = d - 'A' + 36;
        else if (d == '@') dv = 62;
        else if (d == '_') dv = 63;
        else break;
        if (dv >= base) { a->err = 1; return 0; }
        v = v * base + dv;
        any = 1;
        a->i++;
      }
      if (!any) { a->err = 1; return 0; }
      return v;
    }
    a->i = st;
    long long v = 0;
    if (c == '0' && a->i + 1 < a->n && (a->s[a->i + 1] == 'x' || a->s[a->i + 1] == 'X')) {
      a->i += 2;
      int any = 0;
      while (a->i < a->n) {
        char h = a->s[a->i];
        int d = (h >= '0' && h <= '9') ? h - '0'
              : (h >= 'a' && h <= 'f') ? h - 'a' + 10
              : (h >= 'A' && h <= 'F') ? h - 'A' + 10 : -1;
        if (d < 0) break;
        v = v * 16 + d;
        any = 1;
        a->i++;
      }
      if (!any) { a->err = 1; return 0; }
      return v;
    }
    if (c == '0' && a->i + 1 < a->n && a->s[a->i + 1] >= '0' && a->s[a->i + 1] <= '9') {
      a->i++;
      while (a->i < a->n && a->s[a->i] >= '0' && a->s[a->i] <= '7') {
        v = v * 8 + (a->s[a->i] - '0');
        a->i++;
      }
      if (a->i < a->n && a->s[a->i] >= '8' && a->s[a->i] <= '9') { a->err = 1; return 0; }
      return v;
    }
    while (a->i < a->n && a->s[a->i] >= '0' && a->s[a->i] <= '9') {
      v = v * 10 + (a->s[a->i] - '0');
      a->i++;
    }
    return v;
  }
  if ((c >= 'A' && c <= 'Z') || (c >= 'a' && c <= 'z') || c == '_') {
    char *name = NULL;
    if (!ar_ident(a, &name)) { a->err = 1; return 0; }
    long long v = ar_var_value(a, name);
    /* 后缀 ++/--：返回旧值。 */
    ar_ws(a);
    if (a->i + 1 < a->n && a->s[a->i] == '+' && a->s[a->i + 1] == '+') {
      a->i += 2;
      ar_var_store(a, name, v + 1);
      return v;
    }
    if (a->i + 1 < a->n && a->s[a->i] == '-' && a->s[a->i + 1] == '-') {
      a->i += 2;
      ar_var_store(a, name, v - 1);
      return v;
    }
    return v;
  }
  a->err = 1;
  return 0;
}

static long long ipow(long long base, long long exp) {
  if (exp < 0) return 0;
  long long r = 1;
  while (exp > 0) {
    if (exp & 1) r *= base;
    base *= base;
    exp >>= 1;
  }
  return r;
}

static long long ar_pow(Arith *a);

static long long ar_pow(Arith *a) {
  long long v = ar_primary(a);
  ar_ws(a);
  if (a->i + 1 < a->n && a->s[a->i] == '*' && a->s[a->i + 1] == '*') {
    a->i += 2;
    long long e = ar_pow(a);
    v = ipow(v, e);
  }
  return v;
}

static long long ar_mul(Arith *a) {
  long long v = ar_pow(a);
  for (;;) {
    ar_ws(a);
    if (a->i >= a->n) return v;
    char c = a->s[a->i];
    if (c != '*' && c != '/' && c != '%') return v;
    a->i++;
    long long r = ar_pow(a);
    if (a->skip) continue;
    if (c == '*') v *= r;
    else if (r == 0) { a->err = 1; v = 0; }
    else if (v == LLONG_MIN && r == -1) v = c == '/' ? LLONG_MIN : 0;
    else if (c == '/') v /= r;
    else v %= r;
  }
}

static long long ar_add(Arith *a) {
  long long v = ar_mul(a);
  for (;;) {
    ar_ws(a);
    if (a->i >= a->n) return v;
    char c = a->s[a->i];
    if (c == '+' || c == '-') {
      a->i++;
      long long r = ar_mul(a);
      v = c == '+' ? v + r : v - r;
      continue;
    }
    return v;
  }
}

static long long ar_shift(Arith *a) {
  long long v = ar_add(a);
  for (;;) {
    ar_ws(a);
    if (a->i >= a->n) return v;
    if (a->i + 1 < a->n && a->s[a->i] == '<' && a->s[a->i + 1] == '<') {
      a->i += 2;
      v = (long long)((unsigned long long)v << (ar_add(a) & 63));
      continue;
    }
    if (a->i + 1 < a->n && a->s[a->i] == '>' && a->s[a->i + 1] == '>') {
      a->i += 2;
      v >>= (ar_add(a) & 63);
      continue;
    }
    return v;
  }
}

static long long ar_rel(Arith *a) {
  long long v = ar_shift(a);
  for (;;) {
    ar_ws(a);
    if (a->i >= a->n) return v;
    if (a->i + 1 < a->n) {
      char c = a->s[a->i], d = a->s[a->i + 1];
      if (c == '<' && d == '=') { a->i += 2; v = v <= ar_shift(a); continue; }
      if (c == '>' && d == '=') { a->i += 2; v = v >= ar_shift(a); continue; }
    }
    char c = a->s[a->i];
    if (c == '<') { a->i++; v = v < ar_shift(a); continue; }
    if (c == '>') { a->i++; v = v > ar_shift(a); continue; }
    return v;
  }
}

static long long ar_eq(Arith *a) {
  long long v = ar_rel(a);
  for (;;) {
    ar_ws(a);
    if (a->i + 1 < a->n && a->s[a->i] == '=' && a->s[a->i + 1] == '=') { a->i += 2; v = v == ar_rel(a); continue; }
    if (a->i + 1 < a->n && a->s[a->i] == '!' && a->s[a->i + 1] == '=') { a->i += 2; v = v != ar_rel(a); continue; }
    return v;
  }
}

static long long ar_band(Arith *a) {
  long long v = ar_eq(a);
  for (;;) {
    ar_ws(a);
    if (a->i < a->n && a->s[a->i] == '&' && !(a->i + 1 < a->n && a->s[a->i + 1] == '&')) {
      a->i++;
      v &= ar_eq(a);
      continue;
    }
    return v;
  }
}

static long long ar_bxor(Arith *a) {
  long long v = ar_band(a);
  for (;;) {
    ar_ws(a);
    if (a->i < a->n && a->s[a->i] == '^') { a->i++; v ^= ar_band(a); continue; }
    return v;
  }
}

static long long ar_bor(Arith *a) {
  long long v = ar_bxor(a);
  for (;;) {
    ar_ws(a);
    if (a->i < a->n && a->s[a->i] == '|' && !(a->i + 1 < a->n && a->s[a->i + 1] == '|')) {
      a->i++;
      v |= ar_bxor(a);
      continue;
    }
    return v;
  }
}

static long long ar_land(Arith *a) {
  long long v = ar_bor(a);
  for (;;) {
    ar_ws(a);
    if (a->i + 1 < a->n && a->s[a->i] == '&' && a->s[a->i + 1] == '&') {
      a->i += 2;
      int saved = a->skip;
      a->skip |= !v;
      long long r = ar_bor(a);
      a->skip = saved;
      v = v && r;
      continue;
    }
    return v;
  }
}

static long long ar_lor(Arith *a) {
  long long v = ar_land(a);
  for (;;) {
    ar_ws(a);
    if (a->i + 1 < a->n && a->s[a->i] == '|' && a->s[a->i + 1] == '|') {
      a->i += 2;
      int saved = a->skip;
      a->skip |= v != 0;
      long long r = ar_land(a);
      a->skip = saved;
      v = v || r;
      continue;
    }
    return v;
  }
}

static long long ar_assignment(Arith *a);
static long long ar_cond(Arith *a) {
  long long v = ar_lor(a);
  ar_ws(a);
  if (a->i < a->n && a->s[a->i] == '?') {
    a->i++;
    int saved = a->skip;
    a->skip |= !v;
    long long t = ar_assignment(a);
    ar_ws(a);
    if (a->i < a->n && a->s[a->i] == ':') a->i++;
    else a->err = 1;
    a->skip = saved || v;
    long long f = ar_assignment(a);
    a->skip = saved;
    v = v ? t : f;
  }
  return v;
}

/* 赋值是右结合、低于三目：C 语义。`x += 2` / `x = y = 3`。 */
static long long ar_assignment(Arith *a) {
  size_t save = a->i;
  char *name = NULL;
  if (ar_ident(a, &name)) {
    ar_ws(a);
    static const char *ops[] = {"<<=", ">>=", "+=", "-=", "*=", "/=", "%=", "&=", "^=", "|=", "="};
    for (int k = 0; k < 11; k++) {
      const char *op = ops[k];
      size_t l = strlen(op);
      if (l == 1 && a->i + 1 < a->n && a->s[a->i + 1] == '=') continue;
      if (a->i + l <= a->n && memcmp(a->s + a->i, op, l) == 0) {
        a->i += l;
        long long rhs = ar_assignment(a);
        if (a->err || a->skip) return 0;
        long long old = (l == 1) ? 0 : ar_var_value(a, name);
        long long res;
        switch (op[0]) {
          case '<': res = (long long)((unsigned long long)old << (rhs & 63)); break;
          case '>': res = old >> (rhs & 63); break;
          case '+': res = old + rhs; break;
          case '-': res = old - rhs; break;
          case '*': res = old * rhs; break;
          case '/': if (rhs == 0) { a->err = 1; return 0; } res = old == LLONG_MIN && rhs == -1 ? LLONG_MIN : old / rhs; break;
          case '%': if (rhs == 0) { a->err = 1; return 0; } res = old == LLONG_MIN && rhs == -1 ? 0 : old % rhs; break;
          case '&': res = old & rhs; break;
          case '^': res = old ^ rhs; break;
          case '|': res = old | rhs; break;
          default: res = rhs;
        }
        ar_var_store(a, name, res);
        return res;
      }
    }
  }
  a->i = save;
  return ar_cond(a);
}

static long long arith_expr(Arith *a) {
  long long v = ar_assignment(a);
  for (;;) {
    ar_ws(a);
    if (a->i < a->n && a->s[a->i] == ',') { a->i++; v = ar_assignment(a); }
    else return v;
  }
}

static char *eval_arith(Shell *sh, const char *s, size_t n) {
  /* Arithmetic expressions may contain $VAR / $(cmd); expand them first. */
  Sbuf o, m;
  sbuf_init(&o);
  sbuf_init(&m);
  expand_raw(sh, s, n, NULL, &o, &m, 0);
  free(m.p);
  return sb_arith_value(sh, sbuf_take(&o));
}

/* Evaluate text that has already been expanded without running substitutions twice. */
char *sb_arith_value(Shell *sh, const char *expr) {
  Arith a = {0};
  a.sh = sh;
  a.s = expr;
  a.i = 0;
  a.n = strlen(expr);
  a.err = 0;
  a.depth = 0;
  long long v = arith_expr(&a);
  ar_ws(&a);
  if (a.i != a.n) a.err = 1; /* `2#101` 旧实现只算到 2，尾随垃圾被忽略 */
  if (a.err) return NULL;
  return sb_strfmt("%lld", v);
}

/* ------------------------------------------------------------- patterns */

/* Character run at s[0]: one UTF-8 character, or one byte for ASCII and
 * malformed lead bytes. `end` bounds a slice (NULL: NUL terminated). */
static int gl_len(const char *s, const char *end) {
  int n = sb_utf8_char_len(s);
  if (n > 1 && end != NULL && s + n > end) return 1;
  return n;
}

static unsigned gl_fold(unsigned cp) { return cp >= 'A' && cp <= 'Z' ? cp + 32 : cp; }

static unsigned gl_cp(const char *s, int n) {
  if (n <= 1) return (unsigned char)s[0];
  unsigned cp = (unsigned char)s[0] & (n == 2 ? 0x1Fu : n == 3 ? 0x0Fu : 0x07u);
  for (int k = 1; k < n; k++) cp = cp << 6 | ((unsigned char)s[k] & 0x3Fu);
  return cp;
}

/* Match the bracket expression at *patp (== '[') against the character at s
 * (slen bytes). On success advances *patp past ']' and sets *hit. Returns 0
 * when the bracket is unterminated: bash then treats '[' as a literal. */
static int gl_bracket(const char **patp, const char *s, int slen, int ci, int *hit) {
  const char *pat = *patp + 1;
  int neg = 0, first = 1;
  if (*pat == '!' || *pat == '^') { neg = 1; pat++; }
  unsigned scp = slen > 0 ? gl_cp(s, slen) : 0;
  if (ci) scp = gl_fold(scp);
  for (;;) {
    char c = *pat;
    if (c == 0) return 0;
    if (c == ']' && !first) { pat++; break; }
    first = 0;
    if (c == '[' && (pat[1] == ':' || pat[1] == '.' || pat[1] == '=')) {
      char close[3] = { pat[1], ']', 0 };
      const char *ce = strstr(pat + 2, close);
      if (ce != NULL && ce > pat + 2) {
        size_t cl = (size_t)(ce - (pat + 2));
        int m = pat[1] == ':' ? sb_posix_class_match(pat + 2, cl, s, slen)
                              : (cl == (size_t)slen && memcmp(pat + 2, s, slen) == 0);
        if (m >= 0) {
          if (m) *hit = 1;
          pat = ce + 2;
          continue;
        }
      }
      /* Unknown class: '[' is an ordinary member. */
    }
    char m1[4];
    if (c == '\\' && pat[1] != 0) pat++;
    int n1 = gl_len(pat, NULL);
    if (n1 > (int)sizeof(m1)) n1 = 1;
    memcpy(m1, pat, (size_t)n1);
    pat += n1;
    if (*pat == '-' && pat[1] != 0 && pat[1] != ']') {
      pat++;
      if (*pat == '\\' && pat[1] != 0) pat++;
      int n2 = gl_len(pat, NULL);
      char m2[4];
      if (n2 > (int)sizeof(m2)) n2 = 1;
      memcpy(m2, pat, (size_t)n2);
      pat += n2;
      unsigned lo = gl_cp(m1, n1), hi = gl_cp(m2, n2);
      if (ci) { lo = gl_fold(lo); hi = gl_fold(hi); }
      if (scp >= lo && scp <= hi) *hit = 1;
      continue;
    }
    if ((unsigned)n1 == (unsigned)slen && memcmp(m1, s, slen) == 0) *hit = 1;
    else if (ci && slen == 1 && n1 == 1 && gl_fold((unsigned char)m1[0]) == scp) *hit = 1;
  }
  if (neg) *hit = !*hit;
  *patp = pat;
  return 1;
}

int sb_glob_atom(const char *pat,const char *s,size_t n,int ci,int bracket) {
  if (bracket) {
    int hit=0;
    return gl_bracket(&pat,s,(int)n,ci,&hit) && hit;
  }
  if (strlen(pat)!=n) return 0;
  if (!ci) return memcmp(pat,s,n)==0;
  return gl_fold(gl_cp(pat,(int)n))==gl_fold(gl_cp(s,(int)n));
}

static int gl_match(const char *pat, const char *s, const char *end, int ci) {
  for (;;) {
    char p = *pat;
    int at_end = end != NULL ? s >= end : *s == 0;
    if (p == 0) return at_end;
    if (p == '*') {
      pat++;
      while (*pat == '*') pat++;
      if (*pat == 0) return 1;
      for (const char *t = s; ; t += gl_len(t, end)) {
        if (gl_match(pat, t, end, ci)) return 1;
        if (end != NULL ? t >= end : *t == 0) return 0;
      }
    }
    if (at_end) return 0;
    if (p == '?') {
      s += gl_len(s, end);
      pat++;
      continue;
    }
    if (p == '[') {
      int hit = 0;
      if (gl_bracket(&pat, s, gl_len(s, end), ci, &hit)) {
        if (!hit) return 0;
        s += gl_len(s, end);
        continue;
      }
      p = '['; /* unterminated: literal */
    }
    if (p == '\\' && pat[1] != 0) { p = pat[1]; pat++; }
    if (ci && (unsigned char)p < 0x80 && (unsigned char)*s < 0x80) {
      if (gl_fold((unsigned char)p) != gl_fold((unsigned char)*s)) return 0;
    } else if (p != *s) return 0;
    pat++;
    s++;
  }
}

int sb_glob_match(const char *pat, const char *s, int ci) { return gl_match(pat, s, NULL, ci); }

int sb_glob_match_n(const char *pat, const char *s, size_t n) { return gl_match(pat, s, s + n, 0); }

/* ------------------------------------------------ ${var#pat} style matches */

/* Bytes consumed when the star-free pattern `pat` matches at s (within n
 * bytes), -1 when it does not. A star-free pattern has a fixed number of
 * elements, so one pass decides. */
static int gl_fixed_len(const char *pat, const char *s, size_t n) {
  size_t i = 0;
  const char *p = pat;
  while (*p != 0) {
    if (i >= n) return -1;
    int cl = gl_len(s + i, NULL);
    if (*p == '?') {
      i += (size_t)cl;
      p++;
      continue;
    }
    if (*p == '[') {
      int hit = 0;
      if (!gl_bracket(&p, s + i, cl, 0, &hit)) {
        if (*p != s[i]) return -1;
        p++;
        i++;
        continue;
      }
      if (!hit) return -1;
      i += (size_t)cl;
      continue;
    }
    const char *q = p;
    if (*q == '\\' && q[1] != 0) q++;
    if (*q != s[i]) return -1;
    p = q + 1;
    i++;
  }
  return (int)i;
}

/* Split `pat` at its first unescaped `*` run into `P*Q`. *head is always
 * star-free; *tail is NULL when the pattern has no star at all. Returns 1 when
 * the tail still contains a star (`P*Q*R`). */
static int gl_has_star(const char *s) {
  for (; *s != 0; s++) {
    if (*s == '\\' && s[1] != 0) { s++; continue; }
    if (*s == '*') return 1;
  }
  return 0;
}

static int gl_split(const char *pat, char *buf, size_t cap, char **head, const char **tail) {
  const char *st = pat;
  for (; *st != 0; st++) {
    if (*st == '\\' && st[1] != 0) { st++; continue; }
    if (*st == '*') break;
  }
  if (*st == 0) st = NULL;
  size_t hl = st != NULL ? (size_t)(st - pat) : strlen(pat);
  if (hl < cap) {
    memcpy(buf, pat, hl);
    buf[hl] = 0;
    *head = buf;
  } else *head = sb_strndup(pat, hl);
  if (st == NULL) {
    *tail = NULL;
    return 0;
  }
  const char *t = st;
  while (*t == '*') t++;
  *tail = t;
  return gl_has_star(t);
}

/* Earliest end at or after `from` where the star-free `pat` matches. */
static long gl_first_end(const char *pat, const char *s, size_t n, size_t from) {
  for (size_t i = from; ; i += (size_t)gl_len(s + i, NULL)) {
    int r = gl_fixed_len(pat, s + i, n - i);
    if (r >= 0) return (long)(i + (size_t)r);
    if (i >= n) return -1;
  }
}

/* Latest end where the star-free `pat` matches with a start at or after `from`. */
static long gl_last_end(const char *pat, const char *s, size_t n, size_t from) {
  size_t i = n;
  for (;;) {
    int r = gl_fixed_len(pat, s + i, n - i);
    if (r >= 0) return (long)(i + (size_t)r);
    if (i <= from) return -1;
    i--;
    while (i > from && ((unsigned char)s[i] & 0xC0) == 0x80) i--;
  }
}

/* Earliest start where the star-free `pat` matches and ends by `limit`. */
static long gl_first_start(const char *pat, const char *s, size_t limit) {
  for (size_t i = 0; ; i += (size_t)gl_len(s + i, NULL)) {
    if (gl_fixed_len(pat, s + i, limit - i) >= 0) return (long)i;
    if (i >= limit) return -1;
  }
}

/* Latest start where the star-free `pat` matches and ends by `limit`. */
static long gl_last_start(const char *pat, const char *s, size_t limit) {
  size_t i = limit;
  for (;;) {
    if (gl_fixed_len(pat, s + i, limit - i) >= 0) return (long)i;
    if (i == 0) return -1;
    i--;
    while (i > 0 && ((unsigned char)s[i] & 0xC0) == 0x80) i--;
  }
}

/* First (or last) t where the star-free `pat` matches exactly the tail s[t..n). */
static long gl_tail_start(const char *pat, const char *s, size_t n, int first) {
  if (first) {
    for (size_t i = 0; ; i += (size_t)gl_len(s + i, NULL)) {
      int r = gl_fixed_len(pat, s + i, n - i);
      if (r >= 0 && (size_t)r == n - i) return (long)i;
      if (i >= n) return -1;
    }
  }
  size_t i = n;
  for (;;) {
    int r = gl_fixed_len(pat, s + i, n - i);
    if (r >= 0 && (size_t)r == n - i) return (long)i;
    if (i == 0) return -1;
    i--;
    while (i > 0 && ((unsigned char)s[i] & 0xC0) == 0x80) i--;
  }
}

/* Patterns with several stars: enumerate boundaries (shortest from the left,
 * longest from the right). The budget keeps a pathological value finite. */
static long gl_generic(const char *pat, const char *s, size_t n, int prefix, int longest) {
  size_t budget = 65536;
  if (!longest) {
    for (size_t i = 0; ; i += (size_t)gl_len(s + i, NULL)) {
      if (prefix ? sb_glob_match_n(pat, s, i) : sb_glob_match_n(pat, s + i, n - i)) return (long)i;
      if (i >= n || --budget == 0) return -1;
    }
  }
  size_t i = n;
  for (;;) {
    if (prefix ? sb_glob_match_n(pat, s, i) : sb_glob_match_n(pat, s + i, n - i)) return (long)i;
    if (i == 0 || --budget == 0) return -1;
    i--;
    while (i > 0 && ((unsigned char)s[i] & 0xC0) == 0x80) i--;
  }
}

/* End of the matched prefix; -1 when `pat` matches none of them. */
static int match_prefix_len(const char *pat, const char *s, size_t n, int longest) {
  char hbuf[128];
  char *h;
  const char *t;
  if (gl_split(pat, hbuf, sizeof(hbuf), &h, &t)) return (int)gl_generic(pat, s, n, 1, longest);
  int l = gl_fixed_len(h, s, n);
  if (l < 0) return -1;
  if (t == NULL || *t == 0) return longest && t != NULL ? (int)n : l;
  return (int)(longest ? gl_last_end(t, s, n, (size_t)l) : gl_first_end(t, s, n, (size_t)l));
}

/* Start of the matched suffix; -1 when `pat` matches none of them.
 * `%` removes the shortest suffix (largest start), `%%` the longest. */
static int match_suffix_start(const char *pat, const char *s, size_t n, int longest) {
  char hbuf[128];
  char *h;
  const char *t;
  if (gl_split(pat, hbuf, sizeof(hbuf), &h, &t)) return (int)gl_generic(pat, s, n, 0, longest);
  if (t == NULL) return (int)gl_tail_start(h, s, n, longest);
  long tl = n;
  if (*t != 0) {
    tl = gl_tail_start(t, s, n, 0);
    if (tl < 0) return -1;
  }
  if (*h == 0) return longest ? 0 : (int)tl;
  return (int)(longest ? gl_first_start(h, s, (size_t)tl) : gl_last_start(h, s, (size_t)tl));
}

/* ------------------------------------------------------------ raw slices */

static void expand_core(Shell *sh, const Word *w, Sbuf *out, Sbuf *mask);
static void expand_dollar(Shell *sh, const Word *w, size_t *ip, Sbuf *out, Sbuf *mask, int quoted);

/* Expand a raw source slice where quote characters are still present (used for
 * `${VAR:-word}` operands and case patterns). */
static void expand_raw(Shell *sh, const char *s, size_t n, const unsigned char *q,
                       Sbuf *out, Sbuf *mask, int outer_quoted) {
  if (!q) q = sb_alloc(n+1);
  size_t i = 0;
  while (i < n) {
    char c = s[i];
    int qq = q != NULL ? q[i] : Q_NONE;
    if (c == '\'' && qq == Q_NONE) {
      size_t j = i + 1;
      while (j < n && s[j] != '\'') j++;
      put(out, mask, s + i + 1, j - (i + 1), Q_SQ);
      i = j < n ? j + 1 : n;
      continue;
    }
    if (c == '"' && qq != Q_SQ) {
      size_t j = i + 1;
      size_t k = j;
      while (k < n) {
        if (s[k] == '\\' && k + 1 < n) { k += 2; continue; }
        if (s[k] == '"') break;
        if (s[k] == '$') {
          size_t e = sb_skip_dollar(s, n, k);
          if (e == 0) { k++; continue; }
          k = e;
          continue;
        }
        k++;
      }
      /* Keep hard boundaries and empty arguments from nested "$@". */
      /* Re-mark the inner range as double quoted (the raw slice has no mask). */
      Word view = {0};
      view.s = (char *)s + j;
      view.len = k - j;
      view.quoted = 1;
      view.q = (unsigned char *)sb_alloc(view.len + 1);
      memset(view.q, Q_DQ, view.len);
      expand_core(sh, &view, out, mask);
      i = k < n ? k + 1 : n;
      continue;
    }
    if (c == '\\' && qq == Q_NONE && i + 1 < n) {
      put(out, mask, s + i + 1, 1, Q_SQ);
      i += 2;
      continue;
    }
    /* 双引号内的 operand（"${X:-$Y}"）同样要展开 $、${...}、$(...)：
     * 旧实现只在 Q_NONE 下展开，于是整个 operand 被原样输出成 $Y / $(cmd)。 */
    if (c == '$' && qq != Q_SQ) {
      Word view;
      view.s = (char *)s;
      view.q = (unsigned char *)q;
      view.len = n;
      view.quoted = 0;
      expand_dollar(sh, &view, &i, out, mask, outer_quoted);
      if (i == 0) i = 1;
      continue;
    }
    put(out, mask, &c, 1, outer_quoted ? Q_SQ : (qq == Q_SQ ? Q_SQ : Q_EXP));
    i++;
  }
}

/* --------------------------------------------------- parameter expansion */

static void emit_value(Sbuf *out, Sbuf *mask, const char *v, int quoted) {
  put(out, mask, v, strlen(v), quoted ? Q_SQ : Q_EXP);
}

/* Collapse list markers only for scalar operands, never in a word list. */
static char *take_scalar(Sbuf *o, const Sbuf *m) {
  size_t used = 0;
  for (size_t i = 0; i < o->len; i++) {
    if (m->p[i] == Q_EMPTY) continue;
    o->p[used++] = m->p[i] == Q_BREAK ? ' ' : o->p[i];
  }
  o->len = used;
  if (o->p) o->p[used] = 0;
  return sbuf_take(o);
}

static char *operand_text(Shell *sh, const char *s, size_t n, const unsigned char *q, int *had) {
  Sbuf o, m;
  sbuf_init(&o);
  sbuf_init(&m);
  expand_raw(sh, s, n, q, &o, &m, 0);
  if (had != NULL) *had = o.len > 0;
  char *r = take_scalar(&o, &m);
  free(m.p);
  return r;
}

static int param_named(const char *s, size_t n, size_t *len) {
  if (n == 0) return 0;
  char c = s[0];
  if (c == '@' || c == '*' || c == '#' || c == '?' || c == '$' || c == '!' || c == '-') {
    *len = 1;
    return 1;
  }
  if (c >= '0' && c <= '9') {
    /* ${10} / ${11}：位置参数可以多位；${1}0 仍是 $1 后跟字面 0。 */
    size_t i = 1;
    while (i < n && s[i] >= '0' && s[i] <= '9') i++;
    *len = i;
    return 1;
  }
  if (!((c >= 'A' && c <= 'Z') || (c >= 'a' && c <= 'z') || c == '_')) return 0;
  size_t i = 1;
  while (i < n && ((s[i] >= 'A' && s[i] <= 'Z') || (s[i] >= 'a' && s[i] <= 'z') ||
                   (s[i] >= '0' && s[i] <= '9') || s[i] == '_')) i++;
  *len = i;
  return 1;
}

static const char *special_value(Shell *sh, const char *name, size_t nlen, int *unset) {
  *unset = 0;
  if (nlen > 1) {
    /* 多位位置参数 ${10}..${N}。 */
    int idx = 0;
    for (size_t i = 0; i < nlen; i++) {
      if (name[i] < '0' || name[i] > '9') return NULL;
      if (idx > 214748363) { *unset = 1; return ""; }
      idx = idx * 10 + (name[i] - '0');
    }
    if (idx == 0) return sh->arg0 != NULL ? sh->arg0 : "streambash";
    if (idx <= sh->npos) return sh->pos[idx - 1];
    *unset = 1;
    return "";
  }
  if (nlen != 1) return NULL;
  char c = name[0];
  if (c == '?') return sb_strfmt("%d", sh->last_status);
  if (c == '$') return sb_strfmt("%lu", (unsigned long)GetCurrentProcessId());
  if (c == '!') return sh->last_bg != 0 ? sb_strfmt("%lu", (unsigned long)sh->last_bg) : "";
  if (c == '#') return sb_strfmt("%d", sh->npos);
  if (c == '0') return sh->arg0 != NULL ? sh->arg0 : "streambash";
  if (c >= '1' && c <= '9') {
    int idx = c - '1';
    if (idx < sh->npos) return sh->pos[idx];
    *unset = 1;
    return "";
  }
  if (c == '-') {
    /* bash -c 的非交互缺省标志是 hBc（hashall/braceexpand/命令字符串）。 */
    Sbuf b;
    sbuf_init(&b);
    if (sh->opt_e) sbuf_addc(&b, 'e');
    if (sh->flags & SB_NOGLOB) sbuf_addc(&b, 'f');
    sbuf_addc(&b,'h');
    if (sh->opt_u) sbuf_addc(&b, 'u');
    if (sh->opt_x) sbuf_addc(&b, 'x');
    if (!(sh->flags & SB_NOBRACE)) sbuf_addc(&b,'B');
    if (sh->flags & SB_NOCLOBBER) sbuf_addc(&b,'C');
    if (sh->flags & SB_ERRTRACE) sbuf_addc(&b,'E');
    if (sh->c_string) sbuf_addc(&b, 'c');
    return sbuf_take(&b);
  }
  if (c == '_') return sh->last_arg != NULL ? sh->last_arg : "";
  return NULL;
}

/* 统一查询普通变量 / 位置参数 / 特殊参数；@ 与 * 由调用方展开。 */
static int param_lookup(Shell *sh, const char *name, const char **val, int *is_set) {
  if (strcmp(name, "@") == 0 || strcmp(name, "*") == 0) {
    *is_set = sh->npos > 0;
    *val = NULL;
    return 0;
  }
  if (strcmp(name, "#") == 0) {
    *val = sb_strfmt("%d", sh->npos);
    *is_set = 1;
    return 1;
  }
  int unset = 0;
  const char *v = special_value(sh, name, strlen(name), &unset);
  if (v != NULL) {
    *val = v;
    *is_set = !unset;
    return 1;
  }
  v = sb_var_get(sh, name);
  *val = v;
  *is_set = v != NULL;
  return 1;
}

static void emit_positional(Shell *sh, Sbuf *out, Sbuf *mask, int quoted, int star) {
  const char *ifs = ifs_chars(sh);
  char sep = ifs[0]; /* bash：$* 只用 IFS 第一个字符；IFS="" 则不插分隔符 */
  if (star) {
    for (int i = 0; i < sh->npos; i++) {
      if (i > 0 && sep != 0) putc_m(out, mask, sep, quoted ? Q_SQ : Q_EXP);
      put(out, mask, sh->pos[i], strlen(sh->pos[i]), quoted ? Q_SQ : Q_EXP);
    }
    return;
  }
  if (quoted) {
    for (int i = 0; i < sh->npos; i++) {
      if (i > 0) putc_m(out, mask, 0, Q_BREAK);
      if (sh->pos[i][0] == 0) putc_m(out, mask, 0, Q_EMPTY); /* 空参数保留空字段 */
      else put(out, mask, sh->pos[i], strlen(sh->pos[i]), Q_SQ);
    }
  } else {
    for (int i = 0; i < sh->npos; i++) {
      if (i > 0 && sep != 0) putc_m(out, mask, sep, Q_EXP);
      put(out, mask, sh->pos[i], strlen(sh->pos[i]), Q_EXP);
    }
  }
}

static int unset_ok(Shell *sh, const char *name) {
  if (sh->opt_u) {
    io_eprintf(&SB_IO_STD, "streambash: %s: unbound variable\n", name);
    sh->last_status = 1;
    /* bash: a `set -u` error ends a non-interactive shell (127 with -c). */
    sh->exit_code = sh->c_string ? 127 : 1;
    sh->exit_requested = 1;
    return 0;
  }
  return 1;
}

static const char *utf8_advance(const char *p, size_t count) {
  while (*p && count--) {
    p++;
    while (((unsigned char)*p & 0xc0) == 0x80) p++;
  }
  return p;
}

static int utf8_chars(const char *p) {
  int n = 0;
  while (*p) { p = utf8_advance(p,1); n++; }
  return n;
}

/* ----------------------------------------------- ${...} operator machinery */

/* Operands of ${var/pat/rep} are expanded as if the surrounding double quotes
 * had been removed, so backslashes and quotes keep their unquoted meaning:
 * "${x/p\*q/X}" replaces the literal text `p*q`. */
static void expand_part(Shell *sh, const char *s, size_t n, const unsigned char *q,
                        Sbuf *out, Sbuf *mask) {
  unsigned char *q2 = (unsigned char *)sb_alloc(n + 1);
  for (size_t k = 0; k < n; k++) q2[k] = q[k] == Q_DQ ? Q_NONE : q[k];
  expand_raw(sh, s, n, q2, out, mask, 0);
}

static char *part_text(Shell *sh, const char *s, size_t n, const unsigned char *q, Sbuf *mask) {
  Sbuf t;
  sbuf_init(&t);
  sbuf_init(mask);
  expand_part(sh, s, n, q, &t, mask);
  return sbuf_take(&t);
}

/* Glob pattern from expanded text: quoted metacharacters match literally. */
static char *part_pattern(Shell *sh, const char *s, size_t n, const unsigned char *q) {
  Sbuf m;
  char *t = part_text(sh, s, n, q, &m);
  Sbuf b;
  sbuf_init(&b);
  for (size_t k = 0; t[k] != 0; k++) {
    char c = t[k];
    if (k < m.len && m.p[k] == Q_SQ && strchr("*?@+!()|[]\\",c)) sbuf_addc(&b, '\\');
    sbuf_addc(&b, c);
  }
  free(m.p);
  return sbuf_take(&b);
}

/* patsub_replacement: an unquoted `&` is the matched text, an unquoted
 * backslash quotes the next character. */
static char *part_replacement(Shell *sh, const char *s, size_t n, const unsigned char *q,
                              const char *match, size_t mlen) {
  Sbuf m;
  char *t = part_text(sh, s, n, q, &m);
  Sbuf b;
  sbuf_init(&b);
  for (size_t k = 0; t[k] != 0; k++) {
    char c = t[k];
    int quoted = k < m.len && m.p[k] == Q_SQ;
    if (!quoted && c == '\\' && t[k + 1] != 0) { sbuf_addc(&b, t[++k]); continue; }
    if (!quoted && c == '&') { sbuf_add(&b, match, mlen); continue; }
    sbuf_addc(&b, c);
  }
  free(m.p);
  return sbuf_take(&b);
}

/* Longest match of `pat` at s[pos..n); *len receives its byte length. */
static int gl_match_at(Shell *sh,SbExt *ext,const char *pat, const char *s, size_t n, size_t pos, size_t *len) {
  if (ext) {
    ptrdiff_t m=sb_ext_span(sh,ext,s+pos,n-pos,1,sh->flags&SB_NOCASEMATCH,0);
    if (m<0) return 0;
    *len=(size_t)m;
    return 1;
  }
  char hbuf[128];
  char *h;
  const char *t;
  if (gl_split(pat, hbuf, sizeof(hbuf), &h, &t)) {
    size_t budget = 4096;
    for (size_t e = n - pos + 1; e-- > 0; ) {
      if (sb_glob_match_n(pat, s + pos, e)) { *len = e; return 1; }
      if (--budget == 0) return 0;
    }
    return 0;
  }
  int l = gl_fixed_len(h, s + pos, n - pos);
  if (l < 0) return 0;
  if (t == NULL) { *len = (size_t)l; return 1; }
  if (*t == 0) { *len = n - pos; return 1; }
  long e = gl_last_end(t, s, n, pos + (size_t)l);
  if (e < 0) return 0;
  *len = (size_t)e - pos;
  return 1;
}

static void bad_subst(Shell *sh, const char *what) {
  io_eprintf(&SB_IO_STD, "streambash: %s: bad substitution\n", what);
  sh->last_status = sh->exit_code = 1;
  sh->exit_requested = 1;
}

/* bash: a non-interactive shell leaves when ${var:?} fails; the status is
 * 127 for `bash -c` and 1 for a script file. A subshell only ends itself. */
static void param_fail(Shell *sh, const char *name, const char *msg) {
  io_eprintf(&SB_IO_STD, "streambash: %s: %s\n", name, msg);
  sh->last_status = 1;
  sh->exit_code = sh->c_string ? 127 : 1;
  sh->exit_requested = 1;
}

/* ${var/pat/rep}: NULL on a malformed expansion (empty pattern). */
static char *str_subst(Shell *sh, const char *val, const char *rest, size_t rlen, const unsigned char *rq) {
  int all = rlen > 1 && rest[1] == '/';
  size_t off = all ? 2 : 1;
  int anchor_start = 0, anchor_end = 0;
  if (off < rlen && rest[off] == '#') { anchor_start = 1; off++; }
  else if (off < rlen && rest[off] == '%') { anchor_end = 1; off++; }
  size_t slash = off;
  int sq = 0, dq = 0;
  while (slash < rlen && (sq || dq || rest[slash] != '/')) {
    char c = rest[slash];
    if (c == '\\' && slash + 1 < rlen && !sq) { slash += 2; continue; }
    if (c == '\'' && !dq) sq = !sq;
    else if (c == '"' && !sq) dq = !dq;
    slash++;
  }
  if (slash == off) return NULL;
  char *pat = part_pattern(sh, rest + off, slash - off, rq + off);
  SbExt *ext=(sh->flags & SB_EXTGLOB) ? sb_ext_compile(pat,anchor_end) : NULL;
  const char *rep_s = rest + rlen;
  const unsigned char *rep_q = rq + rlen;
  size_t rep_n = 0;
  if (slash < rlen) { rep_s = rest + slash + 1; rep_q = rq + slash + 1; rep_n = rlen - slash - 1; }
  Sbuf b;
  sbuf_init(&b);
  size_t vlen = strlen(val), ml = 0;
  if (anchor_start) {
    if (gl_match_at(sh,ext,pat, val, vlen, 0, &ml)) {
      sbuf_adds(&b, part_replacement(sh, rep_s, rep_n, rep_q, val, ml));
      sbuf_adds(&b, val + ml);
    } else sbuf_adds(&b, val);
  } else if (anchor_end) {
    size_t cut = vlen + 1;
    if (ext) {
      ptrdiff_t span=sb_ext_span(sh,ext,val,vlen,1,sh->flags&SB_NOCASEMATCH,0);
      if (span>=0) cut=vlen-(size_t)span;
    } else for (size_t p = 0; p <= vlen; p += (size_t)sb_utf8_char_len(val + p)) {
      if (sb_glob_match_n(pat, val + p, vlen - p)) { cut = p; break; }
      if (p >= vlen) break;
    }
    if (cut <= vlen) {
      sbuf_add(&b, val, cut);
      sbuf_adds(&b, part_replacement(sh, rep_s, rep_n, rep_q, val + cut, vlen - cut));
    } else sbuf_adds(&b, val);
  } else if (vlen == 0) {
    /* An empty value still takes one (empty) match. */
    if (gl_match_at(sh,ext,pat, val, 0, 0, &ml)) sbuf_adds(&b, part_replacement(sh, rep_s, rep_n, rep_q, val, 0));
  } else {
    for (size_t pos = 0; pos < vlen && !sh->exit_requested; ) {
      if (gl_match_at(sh,ext,pat, val, vlen, pos, &ml)) {
        sbuf_adds(&b, part_replacement(sh, rep_s, rep_n, rep_q, val + pos, ml));
        pos += ml;
        if (!all) { sbuf_adds(&b, val + pos); break; }
        if (ml == 0) {
          if (pos >= vlen) break;
          size_t take=(size_t)gl_len(val+pos,val+vlen);
          sbuf_add(&b,val+pos,take);
          pos+=take;
        }
      } else {
        size_t take=(size_t)gl_len(val+pos,val+vlen);
        sbuf_add(&b,val+pos,take);
        pos+=take;
      }
    }
  }
  return sbuf_take(&b);
}

/* One UTF-8 character mapped by the Windows tables; 0 when there is no
 * one-to-one mapping (the character is then left alone, like towupper). */
static int case_map(const char *s, int n, int upper, char out[4]) {
  unsigned cp = gl_cp(s, n);
  wchar_t w[3], r[3];
  int wn = cp >= 0x10000 ? 2 : 1;
  if (wn == 2) {
    w[0] = (wchar_t)(0xD800 | ((cp - 0x10000u) >> 10));
    w[1] = (wchar_t)(0xDC00 | ((cp - 0x10000u) & 0x3FFu));
  } else w[0] = (wchar_t)cp;
  w[wn] = 0;
  r[0] = r[1] = r[2] = 0;
  if (LCMapStringW(LOCALE_USER_DEFAULT, upper ? LCMAP_UPPERCASE : LCMAP_LOWERCASE, w, wn, r, 2) != wn) return 0;
  if (wn == 2 && (r[0] < 0xD800 || r[0] > 0xDBFF)) return 0;
  unsigned u = wn == 2 ? 0x10000u + (((unsigned)(r[0] - 0xD800)) << 10) + (unsigned)(r[1] - 0xDC00) : (unsigned)r[0];
  char *utf = sb_utf8(r);
  if (utf == NULL) return 0;
  size_t len = strlen(utf);
  if (len == 0 || len > 4 || gl_cp(utf, (int)len) != u) return 0;
  memcpy(out, utf, len);
  return (int)len;
}

/* ${x^} ${x^^} ${x,} ${x,,}: the first or every character, only those that
 * match `pat` (each character is matched as a whole word). */
static char *pattern_case(Shell *sh,const char *v, int upper, int all, const char *pat) {
  SbExt *ext=(sh && (sh->flags & SB_EXTGLOB)) ? sb_ext_compile(pat,0) : NULL;
  Sbuf b;
  sbuf_init(&b);
  int first = 1;
  for (const char *p = v; *p != 0; ) {
    int cl = sb_utf8_char_len(p);
    if ((all || first) && (*pat == 0 || (ext ? sb_ext_span(sh,ext,p,cl,1,0,0)==cl : sb_glob_match_n(pat,p,(size_t)cl)))) {
      unsigned char c = (unsigned char)*p;
      if (c < 0x80) {
        if (upper && c >= 'a' && c <= 'z') c = (unsigned char)(c - 32);
        else if (!upper && c >= 'A' && c <= 'Z') c = (unsigned char)(c + 32);
        sbuf_addc(&b, (char)c);
      } else {
        char out[4];
        int n = case_map(p, cl, upper, out);
        if (n > 0) sbuf_add(&b, out, (size_t)n);
        else sbuf_add(&b, p, (size_t)cl);
      }
    } else sbuf_add(&b, p, (size_t)cl);
    p += cl;
    first = 0;
  }
  return sbuf_take(&b);
}

/* ${var@Q} needs $'...' as soon as one byte does not print. */
char *sb_str_case(const char *v,int upper,int all,const char *pat) {
  return pattern_case(NULL,v,upper,all,pat);
}

static int quote_needs_ansi(const char *v) {
  for (const char *p = v; *p != 0; ) {
    unsigned char c = (unsigned char)*p;
    if (c < 0x20 || c == 0x7f) return 1;
    if (c < 0x80) { p++; continue; }
    int n = sb_utf8_char_len(p);
    if (n == 1) return 1;
    p += n;
  }
  return 0;
}

static char *quote_value(const char *v) {
  Sbuf b;
  sbuf_init(&b);
  if (!quote_needs_ansi(v)) {
    sbuf_addc(&b, '\'');
    for (const char *p = v; *p != 0; p++) {
      /* A quote ends the string, is escaped, and reopens it: ' -> '\'' */
      if (*p == '\'') { sbuf_adds(&b, "'\\''"); continue; }
      sbuf_addc(&b, *p);
    }
    sbuf_addc(&b, '\'');
    return sbuf_take(&b);
  }
  sbuf_adds(&b, "$'");
  for (const char *p = v; *p != 0; ) {
    unsigned char c = (unsigned char)*p;
    if (c >= 0x80) {
      int n = sb_utf8_char_len(p);
      if (n > 1) { sbuf_add(&b, p, (size_t)n); p += n; continue; }
    } else {
      const char *e = c == '\a' ? "\\a" : c == '\b' ? "\\b" : c == 27 ? "\\E" : c == '\f' ? "\\f"
                    : c == '\n' ? "\\n" : c == '\r' ? "\\r" : c == '\t' ? "\\t" : c == '\v' ? "\\v"
                    : c == '\\' ? "\\\\" : c == '\'' ? "\\'" : NULL;
      if (e != NULL) { sbuf_adds(&b, e); p++; continue; }
      if (c >= 0x20 && c < 0x7f) { sbuf_addc(&b, (char)c); p++; continue; }
    }
    sbuf_addf(&b, "\\%03o", c);
    p++;
  }
  sbuf_addc(&b, '\'');
  return sbuf_take(&b);
}

static void add_utf8(Sbuf *b, unsigned cp) {
  char buf[4];
  int n = cp < 0x80 ? 1 : cp < 0x800 ? 2 : cp < 0x10000 ? 3 : 4;
  if (n == 1) buf[0] = (char)cp;
  else if (n == 2) { buf[0] = (char)(0xC0 | (cp >> 6)); buf[1] = (char)(0x80 | (cp & 0x3F)); }
  else if (n == 3) {
    buf[0] = (char)(0xE0 | (cp >> 12));
    buf[1] = (char)(0x80 | ((cp >> 6) & 0x3F));
    buf[2] = (char)(0x80 | (cp & 0x3F));
  } else {
    buf[0] = (char)(0xF0 | (cp >> 18));
    buf[1] = (char)(0x80 | ((cp >> 12) & 0x3F));
    buf[2] = (char)(0x80 | ((cp >> 6) & 0x3F));
    buf[3] = (char)(0x80 | (cp & 0x3F));
  }
  sbuf_add(b, buf, (size_t)n);
}

static int hexval(char c) {
  return c >= '0' && c <= '9' ? c - '0' : c >= 'a' && c <= 'f' ? c - 'a' + 10
       : c >= 'A' && c <= 'F' ? c - 'A' + 10 : -1;
}

/* ${var@E}: the backslash escapes of echo -e, unknown ones stay as written. */
static char *str_unescape(const char *v) {
  Sbuf b;
  sbuf_init(&b);
  for (const char *p = v; *p != 0; p++) {
    if (*p != '\\' || p[1] == 0) { sbuf_addc(&b, *p); continue; }
    char e = *++p;
    switch (e) {
      case 'a': sbuf_addc(&b, '\a'); break;
      case 'b': sbuf_addc(&b, '\b'); break;
      case 'e': case 'E': sbuf_addc(&b, 27); break;
      case 'f': sbuf_addc(&b, '\f'); break;
      case 'n': sbuf_addc(&b, '\n'); break;
      case 'r': sbuf_addc(&b, '\r'); break;
      case 't': sbuf_addc(&b, '\t'); break;
      case 'v': sbuf_addc(&b, '\v'); break;
      case '\\': sbuf_addc(&b, '\\'); break;
      case '\'': case '"': case '?': sbuf_addc(&b, e); break;
      case 'c': return sbuf_take(&b);
      case 'x': case 'u': case 'U': {
        int max = e == 'x' ? 2 : e == 'u' ? 4 : 8, k = 0, d;
        unsigned cp = 0;
        while (k < max && (d = hexval(p[1])) >= 0) { cp = cp << 4 | (unsigned)d; p++; k++; }
        if (k == 0) { sbuf_addc(&b, '\\'); sbuf_addc(&b, e); break; }
        if (e == 'x') sbuf_addc(&b, (char)cp);
        else add_utf8(&b, cp);
        break;
      }
      default:
        if (e >= '0' && e <= '7') {
          unsigned cp = (unsigned)(e - '0');
          int k = 1;
          while (k < 3 && p[1] >= '0' && p[1] <= '7') { cp = cp << 3 | (unsigned)(p[1] - '0'); p++; k++; }
          sbuf_addc(&b, (char)cp);
        } else {
          sbuf_addc(&b, '\\');
          sbuf_addc(&b, e);
        }
    }
  }
  return sbuf_take(&b);
}

/* ${var@P}: prompt expansion of the common escapes. */
static char *str_prompt(Shell *sh, const char *v) {
  Sbuf b;
  sbuf_init(&b);
  for (const char *p = v; *p != 0; p++) {
    if (*p != '\\' || p[1] == 0) { sbuf_addc(&b, *p); continue; }
    char e = *++p;
    const char *s = NULL;
    switch (e) {
      case 'h': case 'H': {
        wchar_t host[256];
        DWORD hn = 256;
        if (GetComputerNameExW(e == 'h' ? ComputerNameDnsHostname : ComputerNameDnsFullyQualified, host, &hn)) {
          wchar_t *dot = e == 'h' ? wcschr(host, L'.') : NULL;
          if (dot != NULL) *dot = 0;
          char *u = sb_utf8(host);
          sbuf_adds(&b, u != NULL ? u : "");
        }
        break;
      }
      case 'u':
        s = sb_var_get(sh, "USER");
        if (s == NULL) s = sb_getenv("USERNAME");
        if (s == NULL) s = sb_getenv("USER");
        if (s != NULL) sbuf_adds(&b, s);
        break;
      case 'w': case 'W': {
        s = sb_var_get(sh, "PWD");
        if (s == NULL) s = sb_getcwd();
        const char *home = sb_var_get(sh, "HOME");
        if (e == 'w' && home != NULL && *home != 0 && sb_ci_prefix(s, home) && (s[strlen(home)] == 0 || s[strlen(home)] == '/')) {
          sbuf_addc(&b, '~');
          sbuf_adds(&b, s + strlen(home));
        } else if (e == 'W') {
          sbuf_adds(&b, sb_dir_name(s));
        } else sbuf_adds(&b, s);
        break;
      }
      case '$': sbuf_addc(&b, '$'); break;
      case 'n': sbuf_addc(&b, '\n'); break;
      case 'r': sbuf_addc(&b, '\r'); break;
      case 'e': sbuf_addc(&b, 27); break;
      case 'a': sbuf_addc(&b, '\a'); break;
      case 't': case 'T': case '@': case 'A': case 'd': case 'D': {
        SYSTEMTIME st;
        GetLocalTime(&st);
        char buf[64];
        if (e == 't') snprintf(buf, sizeof(buf), "%02u:%02u:%02u", st.wHour, st.wMinute, st.wSecond);
        else if (e == 'T') snprintf(buf, sizeof(buf), "%02u:%02u:%02u", st.wHour % 12 == 0 ? 12 : st.wHour % 12, st.wMinute, st.wSecond);
        else if (e == '@') snprintf(buf, sizeof(buf), "%02u:%02u %cM", st.wHour % 12 == 0 ? 12 : st.wHour % 12, st.wMinute, st.wHour < 12 ? 'A' : 'P');
        else if (e == 'A') snprintf(buf, sizeof(buf), "%02u:%02u", st.wHour % 12 == 0 ? 12 : st.wHour % 12, st.wMinute);
        else {
          static const char *const wd[] = { "Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat" };
          static const char *const mo[] = { "Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec" };
          snprintf(buf, sizeof(buf), "%s %s %2u", wd[st.wDayOfWeek], mo[st.wMonth - 1], st.wDay);
        }
        sbuf_adds(&b, buf);
        break;
      }
      case 'v': sbuf_adds(&b, SB_BASH_LEVEL); break;
      case 'V': sbuf_adds(&b, SB_BASH_VERSION); break;
      case 's': sbuf_adds(&b, sb_base_name(sh->arg0 != NULL ? sh->arg0 : "streambash")); break;
      case '[': case ']': break;
      case '\\': sbuf_addc(&b, '\\'); break;
      default: sbuf_addc(&b, '\\'); sbuf_addc(&b, e);
    }
  }
  return sbuf_take(&b);
}

/* The @ transforms of bash 5.x. `name` is the variable (for @a/@A). */
static char *str_transform(Shell *sh, const char *name, const char *val, char op, int *known) {
  *known = 1;
  switch (op) {
    case 'Q': return quote_value(val);
    case 'E': return str_unescape(val);
    case 'P': {
      char *p = str_prompt(sh, val);
      Word view;
      view.s = p;
      view.q = (unsigned char *)sb_alloc(strlen(p) + 1);
      view.len = strlen(p);
      view.quoted = 0;
      return sb_expand_assign(sh, &view);
    }
    case 'U': return sb_str_case(val, 1, 1, "");
    case 'u': return sb_str_case(val, 1, 0, "");
    case 'L': return sb_str_case(val, 0, 1, "");
    case 'a': return sb_strdup(sb_declare_flags(sh, name, 0));
    case 'A': {
      Sbuf b;
      sbuf_init(&b);
      const char *fl = sb_declare_flags(sh, name, 1);
      if (*fl != 0) sbuf_addf(&b, "declare %s ", fl);
      sbuf_addf(&b, "%s=", name);
      sbuf_adds(&b, quote_value(val));
      return sbuf_take(&b);
    }
    default: *known = 0; return NULL;
  }
}

/* - = ? + with or without a leading colon. Returns the operator or 0. */
static int default_op(const char *rest, size_t rlen, size_t *off, int *colon) {
  size_t o = 0;
  *colon = 0;
  if (rlen > 0 && rest[0] == ':') { o = 1; *colon = 1; }
  if (o < rlen && (rest[o] == '-' || rest[o] == '=' || rest[o] == '?' || rest[o] == '+')) {
    *off = o + 1;
    return rest[o];
  }
  *colon = 0;
  return 0;
}

/* The word operand of ${x:-word} and friends. */
static void emit_word(Shell *sh, const char *s, size_t n, const unsigned char *q, int quoted,
                      Sbuf *out, Sbuf *mask) {
  Sbuf o, m;
  sbuf_init(&o);
  sbuf_init(&m);
  expand_raw(sh, s, n, q, &o, &m, quoted);
  sbuf_add(out, o.p == NULL ? "" : o.p, o.len);
  if (m.len > 0) sbuf_add(mask, m.p, m.len);
  free(o.p);
  free(m.p);
}

/* Operators on one value: # % / ^ , @X, or the value itself. `name` is only
 * needed by @a/@A (NULL for literal elements). */
static void scalar_ops(Shell *sh, const char *name, const char *val, const char *rest, size_t rlen,
                       const unsigned char *rq, int quoted, Sbuf *out, Sbuf *mask) {
  if (rlen == 0) { emit_value(out, mask, val, quoted); return; }
  char c = rest[0];
  if (c == '#' || c == '%') {
    int longest = rlen > 1 && rest[1] == c;
    size_t off = longest ? 2 : 1;
    char *pat = part_pattern(sh, rest + off, rlen - off, rq + off);
    SbExt *ext=(sh->flags & SB_EXTGLOB) ? sb_ext_compile(pat,c=='%') : NULL;
    if (ext) {
      size_t size=strlen(val);
      ptrdiff_t n=sb_ext_span(sh,ext,val,size,longest,0,0);
      if (n>0) val=c=='#' ? val+n : sb_strndup(val,size-(size_t)n);
      emit_value(out,mask,val,quoted);
    } else if (c == '#') {
      int cut = match_prefix_len(pat, val, strlen(val), longest);
      emit_value(out, mask, cut > 0 ? val + cut : val, quoted);
    } else {
      int cut = match_suffix_start(pat, val, strlen(val), longest);
      emit_value(out, mask, cut >= 0 ? sb_strndup(val, (size_t)cut) : val, quoted);
    }
    return;
  }
  if (c == '/') {
    char *r = str_subst(sh, val, rest, rlen, rq);
    if (r == NULL) { bad_subst(sh, "${.../}"); return; }
    emit_value(out, mask, r, quoted);
    return;
  }
  if (c == '^' || c == ',') {
    int all = rlen > 1 && rest[1] == c;
    size_t off = all ? 2 : 1;
    char *pat = part_pattern(sh, rest + off, rlen - off, rq + off);
    emit_value(out, mask, pattern_case(sh,val, c == '^', all, pat), quoted);
    return;
  }
  if (c == '@' && rlen >= 2) {
    int known = 0;
    char *r = str_transform(sh, name, val, rest[1], &known);
    if (!known) { bad_subst(sh, "${...@}"); return; }
    emit_value(out, mask, r, quoted);
    return;
  }
  emit_value(out, mask, val, quoted);
}

/* Elements of $@, $*, ${a[@]} and ${a[*]}: separator before all but the first. */
typedef struct { Shell *sh; Sbuf *out, *mask; int quoted, star, first; } ListOut;

static void list_sep(ListOut *l) {
  if (l->first) { l->first = 0; return; }
  if (l->quoted && !l->star) { putc_m(l->out, l->mask, 0, Q_BREAK); return; }
  char sep = ifs_chars(l->sh)[0];
  if (sep != 0) putc_m(l->out, l->mask, sep, l->quoted ? Q_SQ : Q_EXP);
}

static void list_elem(ListOut *l, const char *v) {
  list_sep(l);
  if (v[0] == 0 && l->quoted && !l->star) putc_m(l->out, l->mask, 0, Q_EMPTY);
  else emit_value(l->out, l->mask, v, l->quoted);
}

static void list_elem_ops(ListOut *l, const char *v, const char *rest, size_t rlen, const unsigned char *rq) {
  if (rlen == 0) { list_elem(l, v); return; }
  list_sep(l);
  Sbuf o, m;
  sbuf_init(&o);
  sbuf_init(&m);
  scalar_ops(l->sh, NULL, v, rest, rlen, rq, l->quoted, &o, &m);
  if (o.len == 0 && l->quoted && !l->star) putc_m(l->out, l->mask, 0, Q_EMPTY);
  sbuf_add(l->out, o.p == NULL ? "" : o.p, o.len);
  if (m.len > 0) sbuf_add(l->mask, m.p, m.len);
  free(o.p);
  free(m.p);
}

/* ${@:off:len}: a slice of the positional parameters. */
static void positional_slice(Shell *sh, const char *rest, size_t rlen, int quoted, int star,
                             Sbuf *out, Sbuf *mask) {
  long off = 0, len = -1;
  char *off_txt = operand_text(sh, rest + 1, rlen - 1, NULL, NULL);
  char *colon = strchr(off_txt, ':');
  if (colon != NULL) *colon++ = 0;
  char *a = sb_arith_value(sh, *off_txt ? off_txt : "0");
  char *b = colon != NULL ? sb_arith_value(sh, *colon ? colon : "0") : NULL;
  if (a == NULL || (colon != NULL && b == NULL)) { bad_subst(sh, "${@:}"); return; }
  off = strtol(a, NULL, 10);
  if (colon != NULL) len = strtol(b, NULL, 10);
  /* Slice the logical vector [$0, $1, ...]. Only $1 onwards live in pos. */
  long long total = (long long)sh->npos + 1;
  long long start = off < 0 ? total + off : off;
  if (colon && len < 0) { bad_subst(sh, "negative positional length"); return; }
  if (start < 0 || start >= total) return;
  long long end = len < 0 || len > total - start ? total : start + len;
  ListOut l = {sh, out, mask, quoted, star, 1};
  for (long long i = start; i < end; i++)
    list_elem(&l, i == 0 ? (sh->arg0 ? sh->arg0 : "streambash") : sh->pos[i - 1]);
}

/* ${@...} / ${*...}. */
static void positional_expand(Shell *sh, const char *name, const char *rest, size_t rlen,
                              const unsigned char *rq, int length, int quoted, Sbuf *out, Sbuf *mask) {
  int star = name[0] == '*';
  if (length) { emit_value(out, mask, sb_strfmt("%d", sh->npos), quoted); return; }
  size_t off = 0;
  int colon = 0;
  int op = default_op(rest, rlen, &off, &colon);
  if (!op && rlen > 0 && rest[0] == ':') { positional_slice(sh, rest, rlen, quoted, star, out, mask); return; }
  ListOut l = {sh, out, mask, quoted, star, 1};
  if (op) {
    int set = sh->npos > 0;
    if (op == '+') { if (set) emit_word(sh, rest + off, rlen - off, rq + off, quoted, out, mask); return; }
    if (set) {
      for (int k = 0; k < sh->npos; k++) list_elem(&l, sh->pos[k]);
      return;
    }
    if (op == '?') {
      char *msg = operand_text(sh, rest + off, rlen - off, rq + off, NULL);
      param_fail(sh, name, msg[0] != 0 ? msg : "parameter not set");
      return;
    }
    emit_word(sh, rest + off, rlen - off, rq + off, quoted, out, mask);
    return;
  }
  for (int k = 0; k < sh->npos; k++) list_elem_ops(&l, sh->pos[k], rest, rlen, rq);
}

typedef struct { long index; const char *value; } Elem;

/* Elements of an indexed or associative array in index order. `keys` returns
 * the subscripts instead of the values. Returns the count or -1. */
static int array_elements(Shell *sh, const char *name, int keys, Elem **out) {
  int cap = 16, n = 0;
  Elem *e = (Elem *)sb_alloc(sizeof(Elem) * (size_t)cap);
  if (sb_assoc_p(sh, name)) {
    int cnt = sb_assoc_count(sh, name);
    for (int k = 0; k < cnt; k++) {
      const char *key = sb_assoc_key(sh, name, k);
      if (key == NULL) continue;
      if (n == cap) {
        Elem *next = (Elem *)sb_alloc(sizeof(Elem) * (size_t)cap * 2);
        memcpy(next, e, sizeof(Elem) * (size_t)n);
        e = next;
        cap *= 2;
      }
      e[n].index = k;
      e[n].value = keys ? key : sb_assoc_value(sh, name, k);
      n++;
    }
  } else {
    int len = sb_array_len(sh, name);
    for (int k = 0; k < len; k++) {
      const char *v = sb_array_get(sh, name, k);
      if (v == NULL) continue;
      if (n == cap) {
        Elem *next = (Elem *)sb_alloc(sizeof(Elem) * (size_t)cap * 2);
        memcpy(next, e, sizeof(Elem) * (size_t)n);
        e = next;
        cap *= 2;
      }
      e[n].index = k;
      e[n].value = keys ? sb_strfmt("%ld", (long)k) : v;
      n++;
    }
  }
  *out = e;
  return n;
}

/* ${a[@]...} / ${a[*]...} / ${!a[@]}. */
static void array_expand(Shell *sh, const char *name, const char *rest, size_t rlen, const unsigned char *rq,
                         int star, int keys, int length, int quoted, Sbuf *out, Sbuf *mask) {
  Elem *e = NULL;
  int n = array_elements(sh, name, keys, &e);
  if (length) { emit_value(out, mask, sb_strfmt("%d", n), quoted); return; }
  size_t off = 0;
  int colon = 0;
  int op = default_op(rest, rlen, &off, &colon);
  ListOut l = {sh, out, mask, quoted, star, 1};
  if (!op && rlen > 0 && rest[0] == ':') {
    /* ${a[@]:off:len}: off counts elements (from the end when negative). */
    char *off_txt = operand_text(sh, rest + 1, rlen - 1, NULL, NULL);
    char *colonp = strchr(off_txt, ':');
    if (colonp != NULL) *colonp++ = 0;
    char *a = sb_arith_value(sh, *off_txt ? off_txt : "0");
    char *b = colonp != NULL ? sb_arith_value(sh, *colonp ? colonp : "0") : NULL;
    if (a == NULL || (colonp != NULL && b == NULL)) { bad_subst(sh, "${a[@]:}"); return; }
    long o = strtol(a, NULL, 10), cnt = b != NULL ? strtol(b, NULL, 10) : n;
    if (o < 0) o += n;
    if (o < 0) o = 0;
    for (long k = o; k < n && k - o < cnt; k++) list_elem(&l, e[k].value);
    return;
  }
  if (op) {
    int set = n > 0;
    if (op == '+') { if (set) emit_word(sh, rest + off, rlen - off, rq + off, quoted, out, mask); return; }
    if (set) {
      for (int k = 0; k < n; k++) list_elem(&l, e[k].value);
      return;
    }
    if (op == '?') {
      char *msg = operand_text(sh, rest + off, rlen - off, rq + off, NULL);
      param_fail(sh, name, msg[0] != 0 ? msg : "parameter not set");
      return;
    }
    emit_word(sh, rest + off, rlen - off, rq + off, quoted, out, mask);
    return;
  }
  for (int k = 0; k < n; k++) list_elem_ops(&l, e[k].value, rest, rlen, rq);
}

const char *sb_ref_key(Shell *sh,const char *name,const char *sub) {
  return sb_assoc_p(sh,name) ? operand_text(sh,sub,strlen(sub),NULL,NULL) : sub;
}

/* One array element: arithmetic subscript for indexed arrays, any text for
 * associative ones. NULL when the element is unset. */
static const char *array_elem(Shell *sh, const char *name, const char *sub, size_t sn) {
  if (sb_assoc_p(sh, name)) {
    char *key = operand_text(sh, sub, sn, NULL, NULL);
    return sb_assoc_get(sh, name, key);
  }
  char *expr = sn != 0 ? sb_eval_arith_text(sh, sb_strndup(sub, sn)) : NULL;
  long idx = expr != NULL ? strtol(expr, NULL, 10) : 0;
  if (expr == NULL || idx >= 1048576 || idx < -1048576) {
    io_ewrites(&SB_IO_STD, "streambash: invalid array subscript\n");
    sh->exit_requested = sh->exit_code = 1;
    return NULL;
  }
  if (idx < 0) idx += sb_array_len(sh, name);
  if (idx < 0) return NULL;
  return sb_array_get(sh, name, (int)idx);
}

/* Handle the inside of ${...}. */
static void param_inner(Shell *sh, const char *s, size_t n, const unsigned char *q,
                        int quoted, Sbuf *out, Sbuf *mask) {
  if (!q) q = sb_alloc(n + 1);
  int length = 0, indirect = 0;
  size_t i = 0;
  if (i < n && s[i] == '#') { length = 1; i++; }
  else if (i < n && s[i] == '!') {
    if (i + 1 < n && s[i + 1] == '#') { length = 1; i += 2; }
    else { indirect = 1; i++; }
  }
  size_t nlen = 0;
  if (!param_named(s + i, n - i, &nlen)) {
    /* ${#} (count) is legal; ${} and other malformed forms are errors. */
    if (length && i >= n) { emit_value(out, mask, sb_strfmt("%d", sh->npos), quoted); return; }
    if (n == 0) { bad_subst(sh, "${}"); return; }
    emit_value(out, mask, "", quoted);
    return;
  }
  char *name = sb_strndup(s + i, nlen);
  i += nlen;
  /* ${a[...]}: an array subscript. It precedes the ${!name} indirection
   * because ${!a[@]} lists the subscripts. */
  size_t sub_off = i + 1, sub_len = 0;
  int has_sub = 0;
  if (i < n && s[i] == '[') {
    size_t close = i + 1;
    int depth = 0;
    while (close < n && (s[close] != ']' || depth > 0)) {
      if (s[close] == '[') depth++;
      else if (s[close] == ']') depth--;
      close++;
    }
    if (close < n) { has_sub = 1; sub_len = close - i - 1; i = close + 1; }
  }
  const char *rest = s + i;
  size_t rlen = n - i;
  const unsigned char *rq = q + i;
  const char *sub = s + sub_off;
  const unsigned char *subq = q + sub_off;

  /* ${!prefix@} / ${!prefix*}: the variables beginning with prefix. */
  if (indirect && !has_sub && rlen == 1 && (rest[0] == '@' || rest[0] == '*')) {
    size_t plen = strlen(name);
    int first = 1;
    for (int k = 0; k < sh->nvars; k++) {
      if (strncmp(sh->vars[k].name, name, plen) != 0) continue;
      if (!first) {
        if (quoted && rest[0] == '@') putc_m(out, mask, 0, Q_BREAK);
        else putc_m(out, mask, ' ', quoted ? Q_SQ : Q_EXP);
      }
      put(out, mask, sh->vars[k].name, strlen(sh->vars[k].name), quoted ? Q_SQ : Q_EXP);
      first = 0;
    }
    return;
  }
  if (sb_attr_get(sh,name)&VA_NAMEREF) {
    const char *key=NULL, *target=sb_ref_target(sh,name,&key);
    if (target && indirect && !has_sub && !rlen) {
      if (key) target=sb_strfmt("%s[%s]",target,key);
      if (sb_ref_raw(sh,name)) emit_value(out,mask,target,quoted);
      return;
    }
    if (target && !key) name=(char *)target;
    else if (has_sub) {
      if (length) emit_value(out,mask,"0",quoted);
      return;
    }
  }

  int star_sub = has_sub && sub_len == 1 && (sub[0] == '@' || sub[0] == '*');
  if (!indirect && (name[0] == '@' || name[0] == '*')) {
    positional_expand(sh, name, rest, rlen, rq, length, quoted, out, mask);
    return;
  }
  if (star_sub) {
    array_expand(sh, name, rest, rlen, rq, sub[0] == '*', indirect, length, quoted, out, mask);
    return;
  }

  /* Indirection: the name is read from the variable, operators still apply. */
  if (indirect) {
    const char *v = sb_var_get(sh, name);
    if (v == NULL) v = "";
    name = sb_strdup(v);
  }

  const char *val = NULL;
  int is_set = 0;
  int positional = 0;
  if (has_sub) {
    val = array_elem(sh, name, sub, sub_len);
    is_set = val != NULL;
  } else {
    positional = !param_lookup(sh, name, &val, &is_set);
  }
  if (length) {
    if (positional) { emit_value(out, mask, sb_strfmt("%d", sh->npos), quoted); return; }
    if (val == NULL) val = "";
    emit_value(out, mask, sb_strfmt("%d", utf8_chars(val)), quoted);
    return;
  }

  /* ${var:off[:len]} keeps whole characters. */
  if (!has_sub && rlen > 0 && rest[0] == ':') {
    size_t o = 0;
    int colon = 0;
    if (default_op(rest, rlen, &o, &colon) == 0) {
      if (rlen == 1) { bad_subst(sh, "${...:}"); return; }
      const char *base = val != NULL ? val : "";
      size_t off = 1;
      char *off_txt = operand_text(sh, rest + off, rlen - off, rq + off, NULL);
      char *colonp = strchr(off_txt, ':');
      if (colonp != NULL) *colonp++ = 0;
      char *a = sb_arith_value(sh, *off_txt ? off_txt : "0");
      char *b = colonp != NULL ? sb_arith_value(sh, *colonp ? colonp : "0") : NULL;
      if (a == NULL || (colonp != NULL && b == NULL)) {
        io_ewrites(&SB_IO_STD, "streambash: invalid substring expression\n");
        sh->exit_requested = sh->exit_code = 1;
        return;
      }
      long vlen = utf8_chars(base);
      long start = strtol(a, NULL, 10);
      if (start < 0) start += vlen;
      if (start < 0 || start > vlen) return;
      long len = b != NULL ? strtol(b, NULL, 10) : vlen - start;
      if (len < 0) len += vlen - start;
      if (len < 0) {
        io_ewrites(&SB_IO_STD, "streambash: substring expression < 0\n");
        sh->exit_requested = sh->exit_code = 1;
        return;
      }
      const char *begin = utf8_advance(base, (size_t)start);
      const char *end = utf8_advance(begin, (size_t)len);
      emit_value(out, mask, sb_strndup(begin, (size_t)(end - begin)), quoted);
      return;
    }
  }

  /* ${var:-word} ${var:=word} ${var:?word} ${var:+word} */
  {
    size_t off = 0;
    int colon = 0;
    int op = default_op(rest, rlen, &off, &colon);
    if (op != 0) {
      int set = val != NULL && (!colon || val[0] != 0);
      if (op == '+') {
        if (set) emit_word(sh, rest + off, rlen - off, rq + off, quoted, out, mask);
        return;
      }
      if (set) {
        emit_value(out, mask, val, quoted);
        return;
      }
      if (op == '?') {
        char *msg = operand_text(sh, rest + off, rlen - off, rq + off, NULL);
        param_fail(sh, name, msg[0] != 0 ? msg : colon ? "parameter null or not set" : "parameter not set");
        return;
      }
      if (op == '-') {
        emit_word(sh, rest + off, rlen - off, rq + off, quoted, out, mask);
        return;
      }
      Sbuf o, m;
      sbuf_init(&o);
      sbuf_init(&m);
      expand_raw(sh, rest + off, rlen - off, rq + off, &o, &m, quoted);
      char *text = take_scalar(&o, &m);
      if (op == '=') {
        if (positional) { param_fail(sh, name, "cannot assign to positional parameter"); free(m.p); return; }
        if (has_sub) sb_assign_elem(sh, name, operand_text(sh, sub, sub_len, subq, NULL), text, 0);
        else if (sb_assign(sh,name,text,-1)) sh->exit_requested=sh->exit_code=1;
      }
      emit_value(out, mask, text, quoted);
      free(m.p);
      return;
    }
  }

  if (val == NULL) {
    /* Unset without an operator: nothing (an error under set -u). bash
     * still allows ${unset@Q}. */
    int is_at = rlen >= 2 && rest[0] == '@';
    if (!is_set && !is_at && !unset_ok(sh, name)) return;
    val = "";
  }
  scalar_ops(sh, name, val, rest, rlen, rq, quoted, out, mask);
}

/* $(< file): bash reads the file without running a command. */
static int input_only(Shell *sh, const char *src, size_t len, Sbuf *out) {
  size_t a = 0;
  while (a < len && (src[a] == ' ' || src[a] == '\t' || src[a] == '\n')) a++;
  if (a >= len || src[a] != '<') return 0;
  Lexer lx;
  lex_init(&lx, src + a + 1, len - a - 1);
  Token t;
  if (!lex_next(&lx, &t) || t.kind != TK_WORD) return 0;
  size_t rest = lx.pos;
  while (rest < len - a - 1 && (src[a + 1 + rest] == ' ' || src[a + 1 + rest] == '\t' || src[a + 1 + rest] == '\n')) rest++;
  if (rest != len - a - 1) return 0;
  char *path = sb_expand_assign(sh, &t.word);
  size_t n = 0;
  char *data = sb_read_file(path, &n);
  if (data == NULL) {
    io_eprintf(&SB_IO_STD, "streambash: %s: No such file or directory\n", path);
    sh->cmdsub_status = 1;
    return 1;
  }
  sh->cmdsub_status = 0;
  if (memchr(data, 0, n)) {
    size_t used = 0;
    for (size_t i = 0; i < n; i++) if (data[i]) data[used++] = data[i];
    n = used;
    io_ewrites(&SB_IO_STD, "streambash: warning: command substitution: ignored null byte in input\n");
  }
  sbuf_add(out, data, n);
  free(data);
  return 1;
}

static void emit_cmdsub(Shell *sh, const char *src, size_t len, Sbuf *out, Sbuf *mask, int quoted) {
  char *cap = NULL;
  Sbuf file;
  sbuf_init(&file);
  if (input_only(sh, src, len, &file)) cap = sbuf_take(&file);
  else cap = sb_capture(sh, src, len);
  size_t n = strlen(cap);
  while (n && cap[n - 1] == '\n') {
    n--;
    if (n && cap[n - 1] == '\r') n--;
  }
  put(out, mask, cap, n, quoted ? Q_SQ : Q_EXP);
}

/* w->s[*ip] == '$' */
static void expand_dollar(Shell *sh, const Word *w, size_t *ip, Sbuf *out, Sbuf *mask, int quoted) {
  size_t i = *ip;
  const char *s = w->s;
  size_t len = w->len;
  if (i + 1 >= len) { putc_m(out, mask, '$', quoted ? Q_SQ : Q_NONE); *ip = i + 1; return; }
  char c = s[i + 1];
  if (c == '(') {
    size_t e = sb_skip_dollar(s, len, i);
    if (e == 0) { putc_m(out, mask, '$', quoted ? Q_SQ : Q_NONE); *ip = i + 1; return; }
    if (i + 2 < len && s[i + 2] == '(') {
      char *v = eval_arith(sh, s + i + 3, e - i - 5);
      if (v == NULL) {
        /* 算术错误不能静默输出 0 继续执行：非交互 shell 直接失败。 */
        io_eprintf(&SB_IO_STD, "streambash: arithmetic syntax error\n");
        sh->last_status = 1;
        sh->exit_requested = 1;
        sh->exit_code = 1;
        *ip = e;
        return;
      }
      emit_value(out, mask, v, quoted);
    } else {
      emit_cmdsub(sh, s + i + 2, e - i - 3, out, mask, quoted);
    }
    *ip = e;
    return;
  }
  if (c == '[') {
    /* $[expr]: the old spelling of arithmetic expansion, with assignment. */
    size_t j = i + 2;
    int depth = 1;
    while (j < len) {
      if (s[j] == '\\' && j + 1 < len) { j += 2; continue; }
      if (s[j] == '[') depth++;
      else if (s[j] == ']' && --depth == 0) break;
      j++;
    }
    if (j < len) {
      char *v = eval_arith(sh, s + i + 2, j - i - 2);
      if (v == NULL) {
        io_eprintf(&SB_IO_STD, "streambash: arithmetic syntax error\n");
        sh->last_status = sh->exit_code = 1;
        sh->exit_requested = 1;
      } else emit_value(out, mask, v, quoted);
      *ip = j + 1;
      return;
    }
  }
  if (c == '{') {
    size_t e = sb_skip_dollar(s, len, i);
    if (e == 0) { putc_m(out, mask, '$', quoted ? Q_SQ : Q_NONE); *ip = i + 1; return; }
    const char *inner = s + i + 2;
    size_t ilen = e - i - 3;
    const unsigned char *iq = w->q != NULL ? w->q + i + 2 : NULL;
    param_inner(sh, inner, ilen, iq, quoted, out, mask);
    *ip = e;
    return;
  }
  if (c == '"') {
    /* $"...": locale translation is a no-op; expand the quoted content. */
    size_t e = sb_skip_dollar(s, len, i);
    if (e == 0) { putc_m(out, mask, '$', quoted ? Q_SQ : Q_NONE); *ip = i + 1; return; }
    Word inner;
    inner.s = (char *)s + i + 2;
    inner.len = e - i - 3;
    inner.quoted = 1;
    inner.q = (unsigned char *)sb_alloc(inner.len + 1);
    memset(inner.q, Q_DQ, inner.len);
    expand_core(sh, &inner, out, mask);
    *ip = e;
    return;
  }
  if (c == '\'') {
    /* Should have been decoded by the lexer; treat literally. */
    putc_m(out, mask, '$', quoted ? Q_SQ : Q_NONE);
    *ip = i + 1;
    return;
  }
  if (c == '@' || c == '*') {
    if (quoted) emit_positional(sh, out, mask, 1, c == '*');
    else emit_positional(sh, out, mask, 0, c == '*');
    *ip = i + 2;
    return;
  }
  if (c == '?' || c == '$' || c == '!' || c == '#' || c == '-') {
    int unset = 0;
    const char *v = special_value(sh, &c, 1, &unset);
    emit_value(out, mask, v != NULL ? v : "", quoted);
    *ip = i + 2;
    return;
  }
  if (c >= '0' && c <= '9') {
    int unset = 0;
    const char *v = special_value(sh, &c, 1, &unset);
    if (v == NULL) v = "";
    if (unset && !unset_ok(sh, sb_strfmt("$%c", c))) { *ip = i + 2; return; }
    emit_value(out, mask, v, quoted);
    *ip = i + 2;
    return;
  }
  if ((c >= 'A' && c <= 'Z') || (c >= 'a' && c <= 'z') || c == '_') {
    size_t j = i + 2;
    while (j < len && ((s[j] >= 'A' && s[j] <= 'Z') || (s[j] >= 'a' && s[j] <= 'z') ||
                       (s[j] >= '0' && s[j] <= '9') || s[j] == '_')) j++;
    char *name = sb_strndup(s + i + 1, j - i - 1);
    const char *v = sb_var_get(sh, name);
    if (v == NULL) {
      if (!unset_ok(sh, name)) { *ip = j; return; }
      v = "";
    }
    emit_value(out, mask, v, quoted);
    *ip = j;
    return;
  }
  putc_m(out, mask, '$', quoted ? Q_SQ : Q_NONE);
  *ip = i + 1;
}

/* Tilde expansion at the start of an unquoted word. */
static void expand_tilde(Shell *sh, const Word *w, size_t *ip, Sbuf *out, Sbuf *mask) {
  size_t i = *ip;
  /* 只展开 `~` / `~/...`；`~user` 在无法解析时保持字面（bash 同）。 */
  if (i + 1 < w->len && w->s[i + 1] != '/') {
    putc_m(out, mask, '~', Q_NONE);
    *ip = i + 1;
    return;
  }
  const char *home = sb_var_get(sh, "HOME");
  if (home == NULL || home[0] == 0) home = sb_var_get(sh, "USERPROFILE");
  if (home == NULL) home = "";
  put(out, mask, home, strlen(home), Q_SQ);
  *ip = i + 1;
}

static void expand_core(Shell *sh, const Word *w, Sbuf *out, Sbuf *mask) {
  size_t i = 0;
  int at_start = 1;
  while (i < w->len) {
    char c = w->s[i];
    int q = w->q[i];
    if (q == Q_SQ) {
      putc_m(out, mask, c, Q_SQ);
      i++;
      at_start = 0;
      continue;
    }
    if (q == Q_DQ) {
      /* 双引号内反斜杠只对 $ ` " \ 换行 有转义作用；其余按字面保留。 */
      if (c == '\\' && i + 1 < w->len) {
        char nx = w->s[i + 1];
        if (nx == '$' || nx == '`' || nx == '"' || nx == '\\') {
          putc_m(out, mask, nx, Q_SQ);
          i += 2;
          at_start = 0;
          continue;
        }
        if (nx == '\n') { i += 2; continue; }
      }
      if (c == '$') {
        expand_dollar(sh, w, &i, out, mask, 1);
        at_start = 0;
        continue;
      }
      if (c == '`') {
        size_t e = sb_skip_backtick(w->s, w->len, i);
        if (e == 0) { putc_m(out, mask, c, Q_SQ); i++; continue; }
        Sbuf body;
        sbuf_init(&body);
        for (size_t k = i + 1; k + 1 < e; k++) {
          if (w->s[k] == '\\' && k + 1 < e - 1 && (w->s[k + 1] == '`' || w->s[k + 1] == '\\' || w->s[k + 1] == '$')) {
            sbuf_addc(&body, w->s[k + 1]);
            k++;
          } else {
            sbuf_addc(&body, w->s[k]);
          }
        }
        char *src = sbuf_take(&body);
        emit_cmdsub(sh, src, strlen(src), out, mask, 1);
        i = e;
        at_start = 0;
        continue;
      }
      putc_m(out, mask, c, Q_SQ);
      i++;
      at_start = 0;
      continue;
    }
    if (c == '$') {
      expand_dollar(sh, w, &i, out, mask, 0);
      at_start = 0;
      continue;
    }
    if (c == '`') {
      size_t e = sb_skip_backtick(w->s, w->len, i);
      if (e == 0) { putc_m(out, mask, c, Q_NONE); i++; continue; }
      Sbuf body;
      sbuf_init(&body);
      for (size_t k = i + 1; k + 1 < e; k++) {
        if (w->s[k] == '\\' && k + 1 < e - 1 && (w->s[k + 1] == '`' || w->s[k + 1] == '\\' || w->s[k + 1] == '$')) {
          sbuf_addc(&body, w->s[k + 1]);
          k++;
        } else {
          sbuf_addc(&body, w->s[k]);
        }
      }
      char *src = sbuf_take(&body);
      emit_cmdsub(sh, src, strlen(src), out, mask, 0);
      i = e;
      at_start = 0;
      continue;
    }
    if (c == '~' && at_start) {
      expand_tilde(sh, w, &i, out, mask);
      at_start = 0;
      continue;
    }
    putc_m(out, mask, c, Q_NONE);
    i++;
    at_start = 0;
  }
}

/* --------------------------------------------------------------- fields */

void fields_init(FieldList *fl) {
  fl->v = NULL;
  fl->n = 0;
  fl->cap = 0;
}

void field_push(FieldList *fl, char *v, unsigned char *m, size_t len, int keep) {
  if (fl->n + 1 >= fl->cap) {
    fl->cap = fl->cap == 0 ? 8 : fl->cap * 2;
    Field *next = (Field *)sb_alloc(sizeof(Field) * (size_t)fl->cap);
    if (fl->n > 0) memcpy(next, fl->v, sizeof(Field) * (size_t)fl->n);
    fl->v = next;
  }
  Field *f = &fl->v[fl->n++];
  f->v = v;
  f->m = m;
  f->len = len;
  f->keep = keep;
}

static int ifs_has(const char *ifs, char c) {
  return ifs != NULL && strchr(ifs, c) != NULL;
}
static int ifs_ws(char c) { return c == ' ' || c == '\t' || c == '\n'; }

static void split_flush(Sbuf *v, Sbuf *mm, int keep, FieldList *out) {
  char *vv = sbuf_take(v);
  unsigned char *m2 = (unsigned char *)sbuf_take(mm);
  field_push(out, vv, m2, strlen(vv), keep);
  sbuf_init(v);
  sbuf_init(mm);
}

/* POSIX field splitting：
 *   - 只有 IFS 中出现的字符才切分；IFS 未设置才用默认空格/Tab/换行；
 *   - IFS 空白串折叠、首尾忽略；非空白分隔符产生空字段（前导/中间），
 *     单个尾分隔符不产生尾字段；
 *   - IFS="" 不切分；
 *   - Q_BREAK 是 "$@" 的硬边界，Q_EMPTY 保留空参数。 */
static void split_fields(const char *s, size_t n, const unsigned char *m, const char *ifs, FieldList *out) {
  Sbuf v, mm;
  sbuf_init(&v);
  sbuf_init(&mm);
  int have = 0, keep = 0;
  size_t i = 0;
  while (i < n) {
    unsigned char q = m[i];
    if (q == Q_BREAK) {
      if (have) split_flush(&v, &mm, keep, out);
      have = 0;
      keep = 0;
      i++;
      continue;
    }
    if (q == Q_EMPTY) { have = 1; keep = 1; i++; continue; }
    char c = s[i];
    if (q == Q_EXP && ifs_has(ifs, c)) {
      if (ifs_ws(c)) {
        if (have) { split_flush(&v, &mm, keep, out); have = 0; keep = 0; }
        while (i < n && m[i] == Q_EXP && ifs_has(ifs, s[i]) && ifs_ws(s[i])) i++;
        /* 空白后紧跟一个非空白分隔符：它仍是一个分隔符（并吸收其后的空白）。 */
        if (i < n && m[i] == Q_EXP && ifs_has(ifs, s[i]) && !ifs_ws(s[i])) {
          i++;
          while (i < n && m[i] == Q_EXP && ifs_has(ifs, s[i]) && ifs_ws(s[i])) i++;
        }
        continue;
      }
      /* 非空白 IFS 分隔符：当前字段（可能为空）结束；空字段必须保留。 */
      split_flush(&v, &mm, 1, out);
      have = 0;
      keep = 0;
      i++;
      while (i < n && m[i] == Q_EXP && ifs_has(ifs, s[i]) && ifs_ws(s[i])) i++;
      continue;
    }
    sbuf_addc(&v, s[i]);
    char qq = (char)q;
    sbuf_add(&mm, &qq, 1);
    have = 1;
    if (q != Q_EXP) keep = 1;
    i++;
  }
  if (have) split_flush(&v, &mm, keep, out);
  else { free(v.p); free(mm.p); }
}

/* --------------------------------------------------------------- globbing */


/* --------------------------------------------------------- brace expansion */

/* 大括号展开（{a,b} / {1..5} / {a..e..2}），在字段切分与 glob 之前进行。
 * 只有未加引号的 `{` 才参与展开；嵌套与笛卡尔积通过递归完成。 */
static void br_push(FieldList *l, const char *s, size_t n, const unsigned char *m) {
  unsigned char *mm = (unsigned char *)sb_alloc(n == 0 ? 1 : n);
  for (size_t i = 0; i < n; i++) mm[i] = m != NULL ? m[i] : Q_NONE;
  field_push(l, sb_strndup(s, n), mm, n, 1);
}

static int br_parse_num(const char *s, size_t n, long *out, int *width) {
  size_t i = 0;
  int neg = 0;
  if (i < n && (s[i] == '+' || s[i] == '-')) { neg = s[i] == '-'; i++; }
  if (i >= n) return 0;
  long v = 0;
  for (; i < n; i++) {
    if (s[i] < '0' || s[i] > '9') return 0;
    v = v * 10 + (s[i] - '0');
    if (v > 1000000000L) return 0;
  }
  if (width != NULL) *width = (int)n;
  *out = neg ? -v : v;
  return 1;
}

static int br_is_char(const char *s, size_t n) { return n == 1; }

/* 判断 `{...}` 内容是否是合法的区间表达式（1..5、a..e、01..05..2）。 */
static int br_range_ok(const char *s, size_t n) {
  size_t p[4];
  int np = 0;
  for (size_t i = 0; i < n; i++) {
    if (s[i] == '{') return 0; /* 区间里不再套 brace（bash 允许，此处保守） */
    if (s[i] == '.' && i + 1 < n && s[i + 1] == '.') {
      if (np >= 3) return 0;
      p[np++] = i;
      i++;
    }
  }
  if (np < 1) return 0;
  size_t a = 0, b = p[0];
  size_t c = p[0] + 2, d = np >= 2 ? p[1] : n;
  if (a >= b || c >= d) return 0;
  size_t e = 0, f = 0;
  if (np >= 2) { e = p[1] + 2; f = n; if (e >= f) return 0; }
  long v = 0;
  int num = br_parse_num(s + a, b - a, &v, NULL) && br_parse_num(s + c, d - c, &v, NULL);
  if (np >= 2 && !br_parse_num(s + e, f - e, &v, NULL)) return 0;
  if (num) return 1;
  return br_is_char(s + a, b - a) && br_is_char(s + c, d - c);
}

static void br_fmt_num(char *buf, size_t cap, long v, int width, int pad) {
  if (pad) snprintf(buf, cap, "%0*ld", width, v);
  else snprintf(buf, cap, "%ld", v);
}

static void brace_gen_range(const char *s, size_t n, FieldList *out) {
  size_t p[4];
  int np = 0;
  for (size_t i = 0; i < n; i++) {
    if (s[i] == '.' && i + 1 < n && s[i + 1] == '.') {
      p[np++] = i;
      i++;
      if (np >= 3) break;
    }
  }
  size_t a = 0, b = p[0];
  size_t c = p[0] + 2, d = np >= 2 ? p[1] : n;
  long start = 0, end = 0, step = 1;
  int w1 = 0, w2 = 0;
  int numeric = br_parse_num(s + a, b - a, &start, &w1) && br_parse_num(s + c, d - c, &end, &w2);
  int pad = 0, width = 0;
  if (numeric) {
    /* 任一端有前导零（长度 > 1 且以 0 开头，或 -0...）时补零。 */
    const char *q1 = s + a, *q2 = s + c;
    size_t n1 = b - a, n2 = d - c;
    int z1 = (n1 > 1 && q1[0] == '0') || (n1 > 2 && q1[0] == '-' && q1[1] == '0');
    int z2 = (n2 > 1 && q2[0] == '0') || (n2 > 2 && q2[0] == '-' && q2[1] == '0');
    if (z1 || z2) { pad = 1; width = w1 > w2 ? w1 : w2; }
  } else {
    start = (unsigned char)s[a];
    end = (unsigned char)s[c];
  }
  if (np >= 2) {
    int w3 = 0;
    if (!br_parse_num(s + p[1] + 2, n - (p[1] + 2), &step, &w3) || step == 0) step = 1;
  } else {
    step = end >= start ? 1 : -1;
  }
  if (step > 0 && start > end) step = -step;
  if (step < 0 && start < end) step = -step;
  long count = 0;
  for (long v = start; ; v += step) {
    if ((step > 0 && v > end) || (step < 0 && v < end)) break;
    char buf[64];
    if (numeric) br_fmt_num(buf, sizeof(buf), v, width, pad);
    else snprintf(buf, sizeof(buf), "%c", (int)v);
    br_push(out, buf, strlen(buf), NULL);
    if (++count > 4096) break;
  }
}

static void brace_split_commas(const char *s, size_t n, const unsigned char *m, FieldList *out) {
  int depth = 0;
  size_t start = 0;
  for (size_t i = 0; i <= n; i++) {
    int split = 0;
    if (i == n) split = 1;
    else if (m != NULL && m[i] != Q_NONE) { /* quoted char: never a separator */ }
    else if (s[i] == '{') depth++;
    else if (s[i] == '}') { if (depth > 0) depth--; }
    else if (s[i] == ',' && depth == 0) split = 1;
    if (split) {
      br_push(out, s + start, i - start, m != NULL ? m + start : NULL);
      start = i + 1;
    }
  }
}

static int brace_find(const char *s, size_t n, const unsigned char *m,
                      size_t *bo, size_t *bc, int *is_range) {
  for (size_t i = 0; i + 1 < n; i++) {
    if (s[i] != '{') continue;
    if (m != NULL && m[i] != Q_NONE) continue;
    int depth = 1, comma = 0, dots = 0;
    size_t j = i + 1;
    for (; j < n; j++) {
      if (m != NULL && m[j] != Q_NONE) continue;
      char c = s[j];
      if (c == '{') { depth++; continue; }
      if (c == '}') { depth--; if (depth == 0) break; continue; }
      if (depth != 1) continue;
      if (c == ',') comma = 1;
      else if (c == '.' && j + 1 < n && s[j + 1] == '.' && (m == NULL || m[j + 1] == Q_NONE)) dots = 1;
    }
    if (j >= n) return 0;
    if (comma || (dots && br_range_ok(s + i + 1, j - i - 1))) {
      *bo = i;
      *bc = j;
      *is_range = dots && !comma;
      return 1;
    }
    i = j; /* 无逗号/合法区间的 {...} 原样保留 */
  }
  return 0;
}

static void brace_expand_rec(const char *s, size_t n, const unsigned char *m,
                             FieldList *out, int depth) {
  if (out->n > 4096) return;
  size_t bo = 0, bc = 0;
  int is_range = 0;
  if (!brace_find(s, n, m, &bo, &bc, &is_range)) {
    br_push(out, s, n, m);
    return;
  }
  FieldList alts;
  fields_init(&alts);
  if (is_range) brace_gen_range(s + bo + 1, bc - bo - 1, &alts);
  else brace_split_commas(s + bo + 1, bc - bo - 1, m != NULL ? m + bo + 1 : NULL, &alts);
  if (alts.n == 0 || depth > 16) {
    br_push(out, s, n, m);
    return;
  }
  for (int k = 0; k < alts.n; k++) {
    Sbuf o, mm;
    sbuf_init(&o);
    sbuf_init(&mm);
    sbuf_add(&o, s, bo);
    for (size_t i = 0; i < bo; i++) sbuf_addc(&mm, m != NULL ? (char)m[i] : Q_NONE);
    sbuf_add(&o, alts.v[k].v, alts.v[k].len);
    for (size_t i = 0; i < alts.v[k].len; i++)
      sbuf_addc(&mm, alts.v[k].m != NULL ? (char)alts.v[k].m[i] : Q_NONE);
    sbuf_add(&o, s + bc + 1, n - bc - 1);
    for (size_t i = bc + 1; i < n; i++) sbuf_addc(&mm, m != NULL ? (char)m[i] : Q_NONE);
    brace_expand_rec(o.p, o.len, (const unsigned char *)mm.p, out, depth + 1);
    free(o.p);
    free(mm.p);
  }
}

/* --------------------------------------------------------------- words */

static int word_has_glob_chars(const char *s, size_t n, const unsigned char *m) {
  for (size_t i = 0; i < n; i++) {
    if (m && m[i]!=Q_NONE && m[i]!=Q_EXP) continue;
    if (s[i] == '*' || s[i] == '?' || (strchr("@!+",s[i]) && i+1<n && s[i+1]=='(')) return 1;
    /* 未闭合的 `[` 是普通字符（bash 同）：`[` 作为 test 命令名时不能触发
     * 目录枚举，否则每次循环都要扫一遍 cwd。 */
    if (s[i] == '[') {
      for (size_t j = i + 1; j < n; j++) {
        if (m && m[j]!=Q_NONE && m[j]!=Q_EXP) continue;
        if (s[j] == ']') return 1;
      }
    }
  }
  return 0;
}

/* A quoted empty list has no fields. The lexer already stripped the quotes.
 * Only check words that expanded to zero bytes, never re-evaluate a subscript. */
static int only_quoted_lists(const Word *w) {
  size_t i = 0;
  while (i < w->len) {
    if (w->q[i] != Q_DQ || w->s[i] != '$' || i + 1 >= w->len) return 0;
    if (w->s[i + 1] == '@') { i += 2; continue; }
    if (w->s[i + 1] != '{') return 0;
    size_t end = sb_skip_dollar(w->s, w->len, i);
    if (!end || end <= i + 3) return 0;
    size_t j = i + 2;
    if (w->s[j] == '!') j++;
    if (w->s[j] == '@') j++;
    else {
      size_t name_len;
      if (!param_named(w->s + j, end - 1 - j, &name_len)) return 0;
      j += name_len;
      if (j + 3 >= end || memcmp(w->s + j, "[@]", 3) != 0) return 0;
      j += 3;
    }
    size_t skip;
    int colon;
    if (default_op(w->s + j, end - 1 - j, &skip, &colon)) return 0;
    i = end;
  }
  return i != 0;
}

void sb_expand_word(Shell *sh, const Word *w, FieldList *out) {
  /* Fast path: a plain literal word (no expansion, splitting or glob). */
  int plain = 1;
  for (size_t i = 0; i < w->len; i++) {
    unsigned char q = w->q[i];
    char c = w->s[i];
    if (q != Q_NONE) { plain = 0; break; }
    if (c == '$' || c == '`' || c == '~' || c == '*' || c == '?' || c == '[' || c == '{' || c == '(') { plain = 0; break; }
  }
  if (plain) {
    field_push(out, sb_strdup(w->s), NULL, w->len, 1);
    return;
  }
  Sbuf v, m;
  sbuf_init(&v);
  sbuf_init(&m);
  expand_core(sh, w, &v, &m);
  if (v.len == 0) {
    if (w->quoted && !only_quoted_lists(w)) field_push(out, sb_strdup(""), NULL, 0, 1);
    free(v.p); free(m.p);
    return;
  }

  /* 大括号展开发生在字段切分之前：x{a,b} 先变成 xa、xb，再各自切分/glob。 */
  FieldList be;
  fields_init(&be);
  if (sh->flags & SB_NOBRACE) br_push(&be, v.p == NULL ? "" : v.p, v.len, (const unsigned char *)m.p);
  else brace_expand_rec(v.p == NULL ? "" : v.p, v.len, (const unsigned char *)m.p, &be, 0);
  free(v.p);
  free(m.p);

  FieldList raw;
  fields_init(&raw);
  for (int bi = 0; bi < be.n; bi++) {
    split_fields(be.v[bi].v, be.v[bi].len, be.v[bi].m, ifs_chars(sh), &raw);
  }

  for (int i = 0; i < raw.n; i++) {
    Field *f = &raw.v[i];
    if (!f->keep && f->len == 0) continue;
    if (!(sh->flags&SB_NOGLOB) && word_has_glob_chars(f->v,f->len,f->m)) {
      FieldList g;
      fields_init(&g);
      int count = sb_glob_expand(sh, f->v, f->m, &g);
      if (count > 0) {
        for (int k = 0; k < g.n; k++) field_push(out, g.v[k].v, NULL, g.v[k].len, 1);
        continue;
      }
      if (sh->flags&SB_FAILGLOB) {
        io_eprintf(&SB_IO_STD,"streambash: no match: %s\n",f->v);
        sh->exit_requested=1;
        sh->exit_code=1;
        return;
      }
      if (sh->flags&SB_NULLGLOB) continue;
    }
    field_push(out, sb_strdup(f->v), NULL, f->len, 1);
  }
}

char *sb_expand_plain(Shell *sh, const Word *w) {
  FieldList fl;
  fields_init(&fl);
  sb_expand_word(sh, w, &fl);
  if (fl.n == 0) return sb_strdup("");
  if (fl.n == 1) return sb_strdup(fl.v[0].v);
  sb_expand_ambiguous = 1;
  Sbuf b;
  sbuf_init(&b);
  for (int i = 0; i < fl.n; i++) {
    if (i > 0) sbuf_addc(&b, ' ');
    sbuf_adds(&b, fl.v[i].v);
  }
  return sbuf_take(&b);
}

/* 赋值 RHS / here-string：只做参数、命令、算术、引号去除与波浪线展开，
 * 不做字段切分、不做通配；命令替换的内部换行必须保留（x=$(printf "a\nb\n")）。 */
char *sb_expand_assign(Shell *sh, const Word *w) {
  Sbuf v, m;
  sbuf_init(&v);
  sbuf_init(&m);
  expand_core(sh, w, &v, &m);
  /* bash 的赋值里 `:~` 也做 ~ 展开（x=~/a:~/b）。 */
  const char *home = sb_var_get(sh, "HOME");
  if (home == NULL || home[0] == 0) home = sb_var_get(sh, "USERPROFILE");
  Sbuf r;
  sbuf_init(&r);
  for (size_t i = 0; i < v.len; i++) {
    if (i<m.len && m.p[i]==Q_EMPTY) continue;
    if (i<m.len && m.p[i]==Q_BREAK) { sbuf_addc(&r,' '); continue; }
    int at_seg = i > 0 && v.p[i - 1] == ':';
    int quoted = i < m.len && m.p[i] == Q_SQ;
    if (at_seg && !quoted && v.p[i] == '~' && home != NULL &&
        (i + 1 == v.len || v.p[i + 1] == '/')) {
      sbuf_adds(&r, home);
      continue;
    }
    sbuf_addc(&r, v.p[i]);
  }
  free(v.p);
  free(m.p);
  return sbuf_take(&r);
}

char *sb_expand_pattern(Shell *sh, const Word *w) {
  Sbuf v, m;
  sbuf_init(&v);
  sbuf_init(&m);
  expand_core(sh, w, &v, &m);
  /* 引号/转义掉的 glob 元字符按字面量：case xyz in "*") 不能匹配 xyz。 */
  Sbuf e;
  sbuf_init(&e);
  for (size_t i = 0; i < v.len; i++) {
    char c = v.p[i];
    int quoted = i < m.len && m.p[i] == Q_SQ; /* 只有引号/转义掉的元字符按字面 */
    if (quoted && strchr("*?@+!()|[]\\",c)) sbuf_addc(&e, '\\');
    sbuf_addc(&e, c);
  }
  free(m.p);
  free(v.p);
  return sbuf_take(&e);
}

char *sb_expand_regex(Shell *sh, const Word *w) {
  Sbuf v, m;
  sbuf_init(&v);
  sbuf_init(&m);
  expand_core(sh, w, &v, &m);
  /* bash: any quoted part of the pattern matches itself. */
  Sbuf e;
  sbuf_init(&e);
  for (size_t i = 0; i < v.len; i++) {
    char c = v.p[i];
    int quoted = i < m.len && m.p[i] == Q_SQ;
    if (quoted && strchr("\\.[]{}()*+?^$|", c)) sbuf_addc(&e, '\\');
    sbuf_addc(&e, c);
  }
  free(m.p);
  free(v.p);
  return sbuf_take(&e);
}

int sb_word_has_glob(const Word *w) {
  return word_has_glob_chars(w->s, w->len, w->q);
}

/* Heredoc bodies: `$`, backquote and backslash are special; quotes are literal. */
char *sb_expand_heredoc(Shell *sh, const char *body) {
  size_t n = strlen(body);
  Word view;
  view.s = (char *)body;
  view.len = n;
  view.quoted = 0;
  view.q = (unsigned char *)sb_alloc(n + 1);
  memset(view.q, Q_NONE, n);
  Sbuf o, m;
  sbuf_init(&o);
  sbuf_init(&m);
  size_t i = 0;
  while (i < n) {
    char c = body[i];
    if (c == 92 && i + 1 < n) {
      char d = body[i + 1];
      if (d == '\n') { i += 2; continue; }
      if (d == '$' || d == '`' || d == 92) { putc_m(&o, &m, d, Q_SQ); i += 2; continue; }
      putc_m(&o, &m, c, Q_NONE);
      i++;
      continue;
    }
    if (c == '$') { expand_dollar(sh, &view, &i, &o, &m, 0); continue; }
    if (c == '`') {
      size_t e = sb_skip_backtick(body, n, i);
      if (e == 0) { putc_m(&o, &m, c, Q_NONE); i++; continue; }
      Sbuf b;
      sbuf_init(&b);
      for (size_t k = i + 1; k + 1 < e; k++) {
        if (body[k] == 92 && k + 2 < e && (body[k + 1] == '`' || body[k + 1] == 92 || body[k + 1] == '$')) {
          sbuf_addc(&b, body[k + 1]);
          k++;
        } else {
          sbuf_addc(&b, body[k]);
        }
      }
      char *src = sbuf_take(&b);
      emit_cmdsub(sh, src, strlen(src), &o, &m, 0);
      i = e;
      continue;
    }
    putc_m(&o, &m, c, Q_NONE);
    i++;
  }
  free(m.p);
  return sbuf_take(&o);
}

char *sb_eval_arith_text(Shell *sh, const char *expr) {
  return eval_arith(sh, expr, strlen(expr));
}

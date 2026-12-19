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
  sub.s = val;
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
  sb_var_set(a->sh, name, sb_strfmt("%lld", v), -1);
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

int sb_glob_match(const char *pat, const char *s, int ci) {
  while (*pat != 0) {
    char p = *pat;
    if (p == '*') {
      pat++;
      while (*pat == '*') pat++;
      if (*pat == 0) return 1;
      for (const char *t = s; ; t++) {
        if (sb_glob_match(pat, t, ci)) return 1;
        if (*t == 0) return 0;
      }
    }
    if (p == '?') {
      if (*s == 0) return 0;
      pat++; s++;
      continue;
    }
    if (p == '[') {
      pat++;
      int neg = 0;
      if (*pat == '!' || *pat == '^') { neg = 1; pat++; }
      int hit = 0;
      int first = 1;
      while (*pat != 0 && (*pat != ']' || first)) {
        first = 0;
        char lo = *pat;
        if (lo == '\\' && pat[1] != 0) { lo = pat[1]; pat++; }
        if (pat[1] == '-' && pat[2] != 0 && pat[2] != ']') {
          char hi = pat[2];
          char c = *s;
          if (ci) { c = (char)((c >= 'A' && c <= 'Z') ? c + 32 : c); lo = (char)((lo >= 'A' && lo <= 'Z') ? lo + 32 : lo); hi = (char)((hi >= 'A' && hi <= 'Z') ? hi + 32 : hi); }
          if (c >= lo && c <= hi) hit = 1;
          pat += 3;
          continue;
        }
        char c = *s;
        if (ci) {
          c = (char)((c >= 'A' && c <= 'Z') ? c + 32 : c);
          lo = (char)((lo >= 'A' && lo <= 'Z') ? lo + 32 : lo);
        }
        if (c == lo) hit = 1;
        pat++;
      }
      if (*pat == ']') pat++;
      if (*s == 0) return 0;
      if (hit == neg) return 0;
      s++;
      continue;
    }
    if (p == '\\' && pat[1] != 0) { p = pat[1]; pat++; }
    char c = *s;
    if (ci) {
      c = (char)((c >= 'A' && c <= 'Z') ? c + 32 : c);
      p = (char)((p >= 'A' && p <= 'Z') ? p + 32 : p);
    }
    if (c != p) return 0;
    pat++; s++;
  }
  return *s == 0;
}

static int match_prefix_len(const char *pat, const char *s, size_t n, int longest) {
  char *buf = (char *)sb_alloc(n + 1);
  int best = -1;
  for (size_t i = 0; i <= n; i++) {
    memcpy(buf, s, i);
    buf[i] = 0;
    if (sb_glob_match(pat, buf, 0)) {
      best = (int)i;
      if (!longest) return best;
    }
  }
  return best;
}

static int match_suffix_start(const char *pat, const char *s, size_t n, int longest) {
  /* `%` removes the shortest suffix (largest start), `%%` the longest (smallest start). */
  int best = -1;
  for (size_t i = 0; i <= n; i++) {
    if (sb_glob_match(pat, s + i, 0)) {
      if (best < 0) best = (int)i;
      else if (longest ? (int)i < best : (int)i > best) best = (int)i;
    }
  }
  return best;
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
      Word sub;
      sub.s = (char *)s;
      sub.q = (unsigned char *)q;
      sub.len = n;
      sub.quoted = 1;
      size_t k = j;
      while (k < n) {
        if (s[k] == '\\' && k + 1 < n) { k += 2; continue; }
        if (s[k] == '"') break;
        if (s[k] == '$') {
          size_t save = k;
          size_t e = sb_skip_dollar(s, n, k);
          if (e == 0) { k++; continue; }
          k = e;
          (void)save;
          continue;
        }
        k++;
      }
      Word inner;
      inner.s = (char *)s + j;
      inner.q = (unsigned char *)q + j;
      inner.len = k - j;
      inner.quoted = 1;
      Sbuf tmp, tm;
      sbuf_init(&tmp);
      sbuf_init(&tm);
      /* Re-mark the inner range as double quoted (the raw slice has no mask). */
      Word view = inner;
      unsigned char *qq2 = (unsigned char *)sb_alloc(inner.len + 1);
      for (size_t x = 0; x < inner.len; x++) qq2[x] = Q_DQ;
      view.q = qq2;
      expand_core(sh, &view, &tmp, &tm);
      put(out, mask, tmp.p == NULL ? "" : tmp.p, tmp.len, Q_SQ);
      free(tmp.p);
      free(tm.p);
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

static char *operand_text(Shell *sh, const char *s, size_t n, const unsigned char *q, int *had) {
  Sbuf o, m;
  sbuf_init(&o);
  sbuf_init(&m);
  expand_raw(sh, s, n, q, &o, &m, 0);
  if (had != NULL) *had = o.len > 0;
  char *r = sbuf_take(&o);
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
    sbuf_adds(&b, "hB");
    if (sh->opt_e) sbuf_addc(&b, 'e');
    if (sh->opt_u) sbuf_addc(&b, 'u');
    if (sh->opt_x) sbuf_addc(&b, 'x');
    sbuf_addc(&b, 'c');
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
    sh->exit_requested = 1;
    sh->exit_code = 1;
    return 0;
  }
  return 1;
}

/* ${x@Q}：POSIX 单引号转义（内部 ' 写成 '\''）。 */
static char *shell_quote(const char *v) {
  Sbuf b;
  sbuf_init(&b);
  sbuf_addc(&b, '\'');
  for (const char *p = v; *p != 0; p++) {
    if (*p == '\'') sbuf_adds(&b, "'\\''");
    else sbuf_addc(&b, *p);
  }
  sbuf_addc(&b, '\'');
  return sbuf_take(&b);
}

/* ${a[1]} / ${a[@]} / ${a[*]} / ${#a[@]} / ${!a[@]} */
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

static void emit_array_value(Shell *sh, const char *name, const char *sub, size_t sn,
                             int length, int indirect, int quoted, Sbuf *out, Sbuf *mask) {
  if (sn == 1 && (sub[0] == '@' || sub[0] == '*')) {
    int n = sb_array_len(sh, name);
    int present = 0;
    for (int k = 0; k < n; k++) {
      if (!sb_array_get(sh, name, k)) continue;
      if (length) { present++; continue; }
      if (present++ > 0) {
        if (quoted && sub[0] == '@') putc_m(out, mask, 0, Q_BREAK);
        else putc_m(out, mask, ' ', quoted ? Q_SQ : Q_EXP);
      }
      if (indirect) emit_value(out, mask, sb_strfmt("%d", k), quoted);
      else {
        char *v = sb_array_get(sh, name, k);
        emit_value(out, mask, v != NULL ? v : "", quoted);
      }
    }
    if (length) emit_value(out, mask, sb_strfmt("%d", present), quoted);
    return;
  }
  char *expr = sn ? sb_eval_arith_text(sh, sb_strndup(sub,sn)) : NULL;
  long idx = expr ? strtol(expr,NULL,10) : 0;
  if (!expr || idx >= 1048576 || idx < -1048576) {
    io_ewrites(&SB_IO_STD,"streambash: invalid array subscript\n");
    sh->exit_requested = sh->exit_code = 1;
    return;
  }
  if (indirect) { emit_value(out, mask, sb_strfmt("%ld", idx), quoted); return; }
  int n = sb_array_len(sh, name);
  if (idx < 0) idx += n;
  char *v = (idx >= 0) ? sb_array_get(sh, name, (int)idx) : NULL;
  if (v == NULL) v = "";
  if (length) emit_value(out, mask, sb_strfmt("%d", utf8_chars(v)), quoted);
  else emit_value(out, mask, v, quoted);
}

/* Handle the inside of ${...}. */
static void param_inner(Shell *sh, const char *s, size_t n, const unsigned char *q,
                        int quoted, Sbuf *out, Sbuf *mask) {
  if (!q) q = sb_alloc(n+1);
  int length = 0, indirect = 0;
  size_t i = 0;
  if (i < n && s[i] == '#') { length = 1; i++; }
  else if (i < n && s[i] == '!') {
    if (i + 1 < n && (s[i + 1] == '#' )) { length = 1; i += 2; }
    else { indirect = 1; i++; }
  }

  size_t nlen = 0;
  if (!param_named(s + i, n - i, &nlen)) {
    /* ${#} (count) 合法；${} / 其它畸形形式是 bad substitution。 */
    if (length && i >= n) { emit_value(out, mask, sb_strfmt("%d", sh->npos), quoted); return; }
    if (n == 0) {
      io_eprintf(&SB_IO_STD, "streambash: ${}: bad substitution\n");
      sh->last_status = 1;
      sh->exit_requested = 1;
      sh->exit_code = 1;
      return;
    }
    emit_value(out, mask, "", quoted);
    return;
  }
  char *name = sb_strndup(s + i, nlen);
  i += nlen;
  /* ${a[...]}：索引数组下标。必须放在 ${!name} 间接展开之前，
   * 因为 ${!a[@]} 表示“数组下标列表”。 */
  if (i < n && s[i] == '[') {
    size_t close = i + 1;
    while (close < n && s[close] != ']') close++;
    if (close < n) {
      emit_array_value(sh, name, s + i + 1, close - i - 1, length, indirect, quoted, out, mask);
      return;
    }
  }
  const char *rest = s + i;
  size_t rlen = n - i;
  /* ${!prefix@} / ${!prefix*}：列出以 prefix 开头的变量名。 */
  if (indirect && rlen == 1 && (rest[0] == '@' || rest[0] == '*')) {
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
  if (indirect) {
    const char *v = sb_var_get(sh, name);
    if (v == NULL) v = "";
    name = sb_strdup(v);
  }

  if (length) {
    if (name[0] == '@' || name[0] == '*') {
      /* ${#@} / ${#*} 是位置参数个数，不是 npos 十进制串的长度。 */
      emit_value(out, mask, sb_strfmt("%d", sh->npos), quoted);
      return;
    }
    const char *v = NULL;
    int is_set = 0;
    (void)param_lookup(sh, name, &v, &is_set);
    if (v == NULL) v = "";
    emit_value(out, mask, sb_strfmt("%d", utf8_chars(v)), quoted);
    return;
  }

  if (rlen > 0 && rest[0] == ':' && rlen > 1 &&
      (rest[1] == '-' || rest[1] == '=' || rest[1] == '?' || rest[1] == '+')) {
    char op = rest[1];
    int is_set = 0;
    const char *v = NULL;
    int positional = !param_lookup(sh, name, &v, &is_set);
    if (positional) is_set = sh->npos > 0;
    else if (is_set) is_set = v != NULL && v[0] != 0; /* `:` 变体把空值视为未设置 */
    if (op == '+' ) {
      if (is_set) {
        if (positional) { emit_positional(sh, out, mask, quoted, name[0] == '*'); return; }
        Sbuf o, m;
        sbuf_init(&o); sbuf_init(&m);
        expand_raw(sh, rest + 2, rlen - 2, q + i + 2, &o, &m, quoted);
        sbuf_add(out, o.p == NULL ? "" : o.p, o.len);
        if (m.len > 0) sbuf_add(mask, m.p, m.len);
        free(o.p); free(m.p);
      }
      return;
    }
    if (is_set) {
      if (positional) { emit_positional(sh, out, mask, quoted, name[0] == '*'); return; }
      emit_value(out, mask, v, quoted);
      return;
    }
    if (op == '?') {
      char *msg = operand_text(sh, rest + 2, rlen - 2, q + i + 2, NULL);
      io_eprintf(&SB_IO_STD, "streambash: %s: %s\n", name, msg[0] != 0 ? msg : "parameter not set");
      sh->last_status = 1;
      sh->exit_requested = 1;
      sh->exit_code = 1;
      return;
    }
    Sbuf o, m;
    sbuf_init(&o); sbuf_init(&m);
    expand_raw(sh, rest + 2, rlen - 2, q + i + 2, &o, &m, quoted);
    char *text = sbuf_take(&o);
    if (op == '=') sb_var_set(sh, name, text, 0);
    emit_value(out, mask, text, quoted);
    free(m.p);
    return;
  }
  if (rlen > 0 && (rest[0] == '-' || rest[0] == '=' || rest[0] == '?' || rest[0] == '+')) {
    char op = rest[0];
    int is_set = 0;
    const char *v = NULL;
    int positional = !param_lookup(sh, name, &v, &is_set);
    if (positional) is_set = sh->npos > 0;
    if (op == '+') {
      if (is_set) {
        if (positional) emit_positional(sh, out, mask, quoted, name[0] == '*');
        else expand_raw(sh, rest + 1, rlen - 1, q + i + 1, out, mask, quoted);
      }
      return;
    }
    if (is_set) {
      if (positional) { emit_positional(sh, out, mask, quoted, name[0] == '*'); return; }
      emit_value(out, mask, v, quoted);
      return;
    }
    if (op == '?') {
      char *msg = operand_text(sh, rest + 1, rlen - 1, q + i + 1, NULL);
      io_eprintf(&SB_IO_STD, "streambash: %s: %s\n", name, msg[0] != 0 ? msg : "parameter not set");
      sh->last_status = 1;
      sh->exit_requested = 1;
      sh->exit_code = 1;
      return;
    }
    Sbuf o, m;
    sbuf_init(&o); sbuf_init(&m);
    expand_raw(sh, rest + 1, rlen - 1, q + i + 1, &o, &m, quoted);
    char *text = sbuf_take(&o);
    if (op == '=') sb_var_set(sh, name, text, 0);
    emit_value(out, mask, text, quoted);
    free(m.p);
    return;
  }

  const char *val = NULL;
  int is_set = 0;
  int positional = !param_lookup(sh, name, &val, &is_set);
  if (positional) {
    /* ${@:off:len} / ${*:off:len} 走切片；否则展开全部位置参数。 */
    if (rlen > 0 && rest[0] == ':') {
      long off = 0, len = -1;
      const char *p = rest + 1;
      char *endp = NULL;
      off = strtol(p, &endp, 10);
      if (endp != NULL && *endp == ':') len = strtol(endp + 1, NULL, 10);
      int total = sh->npos;
      int include_arg0 = 0;
      long start;
      if (off < 0) start = total + off;            /* 负数从尾部数：-1 = 最后一个 */
      else if (off == 0) { include_arg0 = 1; start = 0; }
      else start = off - 1;                        /* ${@:2} 从 $2 开始 */
      if (start < 0) start = 0;
      if (start > total) start = total;
      int avail = (include_arg0 ? total + 1 : total) - start;
      if (avail < 0) avail = 0;
      if (len < 0) len = avail;
      if (len > avail) len = avail;
      for (long k = 0; k < len; k++) {
        long vi = start + k;
        const char *pv;
        if (include_arg0) pv = (vi == 0) ? (sh->arg0 != NULL ? sh->arg0 : "streambash") : sh->pos[vi - 1];
        else pv = sh->pos[vi];
        if (name[0] == '*') {
          if (k > 0) {
            char sep = ifs_chars(sh)[0];
            if (sep != 0) putc_m(out, mask, sep, quoted ? Q_SQ : Q_EXP);
          }
          put(out, mask, pv, strlen(pv), quoted ? Q_SQ : Q_EXP);
        } else if (quoted) {
          if (k > 0) putc_m(out, mask, 0, Q_BREAK);
          if (pv[0] == 0) putc_m(out, mask, 0, Q_EMPTY);
          else put(out, mask, pv, strlen(pv), Q_SQ);
        } else {
          if (k > 0) putc_m(out, mask, ' ', Q_EXP);
          put(out, mask, pv, strlen(pv), Q_EXP);
        }
      }
      return;
    }
    emit_positional(sh, out, mask, quoted, name[0] == '*');
    return;
  }
  if (val == NULL) val = "";
  if (rest[0] == '@' && rlen >= 2 && rest[1] == 'Q') {
    emit_value(out, mask, shell_quote(val), quoted);
    return;
  }
  if (rlen == 0) {
    if (!is_set && !unset_ok(sh, name)) return;
    emit_value(out, mask, val, quoted);
    return;
  }

  /* pattern operations */
  if (rest[0] == '#' || rest[0] == '%') {
    int longest = rlen > 1 && (rest[1] == '#' || rest[1] == '%');
    size_t pat_off = longest ? 2 : 1;
    char *pat = operand_text(sh, rest + pat_off, rlen - pat_off, q + i + pat_off, NULL);
    const char *res = val;
    char *tmp = NULL;
    if (rest[0] == '#') {
      int cut = match_prefix_len(pat, val, strlen(val), longest);
      if (cut >= 0) { tmp = sb_strdup(val + cut); res = tmp; }
    } else {
      int cut = match_suffix_start(pat, val, strlen(val), longest);
      if (cut >= 0) { res = sb_strndup(val, (size_t)cut); }
    }
    emit_value(out, mask, res, quoted);
    return;
  }
  if (rest[0] == '/') {
    int all = rlen > 1 && rest[1] == '/';
    size_t off = all ? 2 : 1;
    int anchor_start = 0, anchor_end = 0;
    if (off < rlen && rest[off] == '#') { anchor_start = 1; off++; }
    else if (off < rlen && rest[off] == '%') { anchor_end = 1; off++; }
    size_t slash = off;
    while (slash < rlen && rest[slash] != '/') slash++;
    char *pat = operand_text(sh, rest + off, slash - off, q + i + off, NULL);
    char *rep = slash < rlen ? operand_text(sh, rest + slash + 1, rlen - slash - 1, q + i + slash + 1, NULL) : sb_strdup("");
    Sbuf b;
    sbuf_init(&b);
    size_t vlen = strlen(val);
    if (anchor_start) {
      int cut = match_prefix_len(pat, val, vlen, 1);
      if (cut >= 0) { sbuf_adds(&b, rep); sbuf_adds(&b, val + cut); }
      else sbuf_adds(&b, val);
    } else if (anchor_end) {
      int cut = match_suffix_start(pat, val, vlen, 1);
      if (cut >= 0) { sbuf_add(&b, val, (size_t)cut); sbuf_adds(&b, rep); }
      else sbuf_adds(&b, val);
    } else {
      size_t pos = 0;
      int replaced = 0;
      while (pos <= vlen) {
        int best_end = -1;
        if (!(replaced && !all)) {
          for (size_t e = vlen; e >= pos; e--) {
            char *cand = sb_strndup(val + pos, e - pos);
            int hit = sb_glob_match(pat, cand, 0);
            if (hit) { best_end = (int)e; break; }
            if (e == 0) break;
          }
        }
        if (best_end < 0) { sbuf_addc(&b, val[pos]); pos++; continue; }
        sbuf_adds(&b, rep);
        replaced = 1;
        if (best_end == (int)pos) {
          if (pos < vlen) sbuf_addc(&b, val[pos]);
          pos++;
        } else {
          pos = (size_t)best_end;
        }
        if (!all) {
          sbuf_adds(&b, val + pos);
          pos = vlen + 1;
          break;
        }
      }
    }
    char *rr = sbuf_take(&b);
    emit_value(out, mask, rr, quoted);
    return;
  }
  if (rest[0] == ':') {
    /* ${var:offset[:length]} */
    size_t off = 1;
    char *off_txt = operand_text(sh, rest + off, rlen - off, q + i + off, NULL);
    char *colon = strchr(off_txt, ':');
    if (colon) *colon++ = 0;
    char *from = sb_arith_value(sh, *off_txt ? off_txt : "0");
    char *span = colon ? sb_arith_value(sh,*colon ? colon : "0") : NULL;
    if (!from || (colon && !span)) {
      io_ewrites(&SB_IO_STD,"streambash: invalid substring expression\n");
      sh->exit_requested = sh->exit_code = 1;
      return;
    }
    long start = strtol(from,NULL,10), vlen = utf8_chars(val);
    if (start < 0) start += vlen;
    if (start < 0 || start > vlen) return;
    long len = span ? strtol(span,NULL,10) : vlen-start;
    if (len < 0) len += vlen-start;
    if (len < 0) {
      io_ewrites(&SB_IO_STD,"streambash: substring expression < 0\n");
      sh->exit_requested = sh->exit_code = 1;
      return;
    }
    const char *begin = utf8_advance(val,(size_t)start);
    const char *end = utf8_advance(begin,(size_t)len);
    emit_value(out,mask,sb_strndup(begin,(size_t)(end-begin)),quoted);
    return;
  }
  if (rest[0] == '^' || rest[0] == ',') {
    int all = rlen > 1 && rest[1] == rest[0];
    int upper = rest[0] == '^';
    char *copy = sb_strdup(val);
    for (size_t k = 0; copy[k] != 0; k++) {
      if (!all && k > 0) break;
      char c = copy[k];
      if (upper && c >= 'a' && c <= 'z') copy[k] = (char)(c - 32);
      else if (!upper && c >= 'A' && c <= 'Z') copy[k] = (char)(c + 32);
    }
    emit_value(out, mask, copy, quoted);
    return;
  }

  emit_value(out, mask, val, quoted);
}

static void emit_cmdsub(Shell *sh, const char *src, size_t len, Sbuf *out, Sbuf *mask, int quoted) {
  char *cap = sb_capture(sh, src, len);
  size_t n = strlen(cap);
  while (n > 0 && (cap[n - 1] == '\n' || cap[n - 1] == '\r')) n--;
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
    Sbuf t, tm;
    sbuf_init(&t); sbuf_init(&tm);
    expand_core(sh, &inner, &t, &tm);
    put(out, mask, t.p == NULL ? "" : t.p, t.len, Q_SQ);
    free(t.p); free(tm.p);
    *ip = e;
    return;
  }
  if (c == '\'') {
    /* Should have been decoded by the lexer; treat literally. */
    putc_m(out, mask, '$', quoted ? Q_SQ : Q_NONE);
    *ip = i + 1;
    return;
  }
  size_t nlen = 0;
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

typedef struct { wchar_t *p; unsigned char *esc; size_t len, cap; } WPat;

static void wpat_add(WPat *wp, wchar_t c, int esc) {
  if (wp->len + 2 >= wp->cap) {
    wp->cap = wp->cap == 0 ? 64 : wp->cap * 2;
    wchar_t *np = (wchar_t *)sb_alloc(sizeof(wchar_t) * wp->cap);
    unsigned char *ne = (unsigned char *)sb_alloc(wp->cap);
    if (wp->len > 0) { memcpy(np, wp->p, sizeof(wchar_t) * wp->len); memcpy(ne, wp->esc, wp->len); }
    wp->p = np;
    wp->esc = ne;
  }
  wp->p[wp->len] = c;
  wp->esc[wp->len] = (unsigned char)esc;
  wp->len++;
  wp->p[wp->len] = 0;
}

/* bash 的 glob 区分大小写（Git Bash 在 Windows 上也是），不能做 ASCII 折叠。 */
static int loweq(wchar_t a, wchar_t b) { return a == b; }

static int posix_class_match(const wchar_t *name, size_t n, wchar_t c) {
  if (n == 5 && wcsncmp(name, L"alpha", 5) == 0) return iswalpha((wint_t)c) != 0;
  if (n == 5 && wcsncmp(name, L"digit", 5) == 0) return iswdigit((wint_t)c) != 0;
  if (n == 5 && wcsncmp(name, L"alnum", 5) == 0) return iswalnum((wint_t)c) != 0;
  if (n == 5 && wcsncmp(name, L"space", 5) == 0) return iswspace((wint_t)c) != 0;
  if (n == 5 && wcsncmp(name, L"upper", 5) == 0) return iswupper((wint_t)c) != 0;
  if (n == 5 && wcsncmp(name, L"lower", 5) == 0) return iswlower((wint_t)c) != 0;
  if (n == 5 && wcsncmp(name, L"blank", 5) == 0) return c == L' ' || c == L'\t';
  if (n == 5 && wcsncmp(name, L"punct", 5) == 0) return iswpunct((wint_t)c) != 0;
  if (n == 6 && wcsncmp(name, L"xdigit", 6) == 0) return iswxdigit((wint_t)c) != 0;
  if (n == 5 && wcsncmp(name, L"cntrl", 5) == 0) return iswcntrl((wint_t)c) != 0;
  if (n == 5 && wcsncmp(name, L"graph", 5) == 0) return iswgraph((wint_t)c) != 0;
  if (n == 5 && wcsncmp(name, L"print", 5) == 0) return iswprint((wint_t)c) != 0;
  return 0;
}

static int wmatch(const wchar_t *pat, const unsigned char *esc, const wchar_t *str) {
  while (*pat != 0) {
    wchar_t p = *pat;
    if (!*esc && p == L'*') {
      pat++; esc++;
      while (*pat == L'*' && !*esc) { pat++; esc++; }
      if (*pat == 0) return 1;
      for (const wchar_t *t = str; ; t++) {
        if (wmatch(pat, esc, t)) return 1;
        if (*t == 0) return 0;
      }
    }
    if (!*esc && p == L'?') {
      if (*str == 0) return 0;
      pat++; esc++; str++;
      continue;
    }
    if (!*esc && p == L'[') {
      pat++; esc++;
      int neg = 0;
      if (*pat == L'!' || *pat == L'^') { neg = 1; pat++; esc++; }
      int hit = 0, first = 1;
      while (*pat != 0 && (*pat != L']' || first)) {
        first = 0;
        /* POSIX 字符类：[[:alpha:]] / [[:digit:]] … */
        if (*pat == L'[' && pat[1] == L':') {
          const wchar_t *q = pat + 2;
          while (*q != 0 && !(*q == L':' && q[1] == L']')) q++;
          if (*q == L':' && q[1] == L']') {
            if (posix_class_match(pat + 2, (size_t)(q - (pat + 2)), *str)) hit = 1;
            size_t adv = (size_t)((q + 2) - pat);
            pat += adv;
            esc += adv;
            continue;
          }
        }
        wchar_t lo = *pat;
        if (pat[1] == L'-' && pat[2] != 0 && pat[2] != L']') {
          wchar_t hi = pat[2];
          if (*str >= lo && *str <= hi) hit = 1;
          pat += 3; esc += 3;
          continue;
        }
        if (loweq(*str, lo)) hit = 1;
        pat++; esc++;
      }
      if (*pat == L']') { pat++; esc++; }
      if (*str == 0) return 0;
      if (hit == neg) return 0;
      str++;
      continue;
    }
    wchar_t c = *str;
    if (*esc && p == L'\\' && pat[1] != 0) { p = pat[1]; pat++; esc++; }
    if (!loweq(c, p)) return 0;
    pat++; esc++; str++;
  }
  return *str == 0;
}

typedef struct { char **v; int n, cap; } SList;

static void slist_push(SList *l, char *s) {
  if (l->n + 1 >= l->cap) {
    l->cap = l->cap == 0 ? 16 : l->cap * 2;
    char **next = (char **)sb_alloc(sizeof(char *) * (size_t)l->cap);
    if (l->n > 0) memcpy(next, l->v, sizeof(char *) * (size_t)l->n);
    l->v = next;
  }
  l->v[l->n++] = s;
}

static int slist_cmp(const void *a, const void *b) {
  return strcmp(*(const char *const *)a, *(const char *const *)b);
}

static int field_cmp(const void *a, const void *b) {
  const Field *fa = (const Field *)a;
  const Field *fb = (const Field *)b;
  return strcmp(fa->v, fb->v);
}

/* Turn `/c/...` into `C:/...`, `/tmp/...` into the temp dir, `~` already handled. */
static char *glob_rootify(const char *in) {
  if (in[0] == '/' && in[1] != 0 && in[2] == '/' && ((in[1] >= 'a' && in[1] <= 'z') || (in[1] >= 'A' && in[1] <= 'Z'))) {
    char drive = (char)((in[1] >= 'a' ? in[1] - 32 : in[1]));
    return sb_strfmt("%c:%s", drive, in + 2);
  }
  if (strcmp(in, "/") == 0) {
    char *cwd = sb_getcwd();
    char drive = cwd[0];
    return sb_strfmt("%c:/", drive);
  }
  if (strncmp(in, "/tmp/", 5) == 0) {
    const char *t = sb_getenv("TEMP");
    if (t == NULL) t = sb_getenv("TMP");
    if (t != NULL) {
      char *p = sb_strfmt("%s/%s", t, in + 5);
      for (char *x = p; *x != 0; x++) if (*x == '\\') *x = '/';
      return p;
    }
  }
  if (in[0] == '/') {
    char *cwd = sb_getcwd();
    char drive = cwd[0];
    return sb_strfmt("%c:%s", drive, in);
  }
  return sb_strdup(in);
}

/* Enumerate `dir` and return names matching `pat` (wide). */
static int list_matches(const char *dir, const WPat *pat, SList *out) {
  wchar_t *wdir = sb_wide(dir[0] == 0 ? "." : dir);
  if (wdir == NULL) return 0;
  wchar_t mask[MAX_PATH * 4];
  swprintf(mask, MAX_PATH * 4, L"%ls\\*", wdir);
  WIN32_FIND_DATAW fd;
  HANDLE h = FindFirstFileW(mask, &fd);
  if (h == INVALID_HANDLE_VALUE) return 0;
  int count = 0;
  do {
    if (wcscmp(fd.cFileName, L".") == 0 || wcscmp(fd.cFileName, L"..") == 0) continue;
    if (fd.cFileName[0] == L'.' && (pat->len == 0 || pat->p[0] != L'.')) continue;
    if (!wmatch(pat->p, pat->esc, fd.cFileName)) continue;
    char *name = sb_utf8(fd.cFileName);
    if (name == NULL) continue;
    char *joined = dir[0] == 0 ? sb_strdup(name) : sb_strfmt("%s/%s", dir, name);
    slist_push(out, joined);
    count++;
  } while (FindNextFileW(h, &fd));
  FindClose(h);
  return count;
}

int sb_glob_expand(Shell *sh, const char *pat, const unsigned char *mask, FieldList *out) {
  (void)sh;
  (void)mask;
  char *rooted = glob_rootify(pat);
  char *work = sb_strdup(rooted);
  char *prefix = "";
  if (work[0] != 0 && work[1] == ':' && (work[2] == '/' || work[2] == 0)) {
    prefix = sb_strndup(work, 3);
    work += 3;
  } else if (work[0] == '/') {
    prefix = "/";
    work++;
  }

  SList cur;
  memset(&cur, 0, sizeof(cur));
  slist_push(&cur, prefix[0] == 0 ? sb_strdup("") : sb_strdup(prefix));

  char *save = NULL;
  for (char *comp = strtok_s(work, "/", &save); comp != NULL; comp = strtok_s(NULL, "/", &save)) {
    WPat wp;
    memset(&wp, 0, sizeof(wp));
    const char *p = comp;
    int has_wild = 0;
    while (*p != 0) {
      char c = *p;
      if (c == '\\' && p[1] != 0) { wpat_add(&wp, (wchar_t)(unsigned char)p[1], 1); p += 2; continue; }
      if (c == '*' || c == '?' || c == '[') has_wild = 1;
      wpat_add(&wp, (wchar_t)(unsigned char)c, 0);
      p++;
    }
    SList next;
    memset(&next, 0, sizeof(next));
    for (int i = 0; i < cur.n; i++) {
      if (!has_wild) {
        char *joined = cur.v[i][0] == 0 ? sb_strdup(comp) : sb_strfmt("%s%s%s", cur.v[i], cur.v[i][strlen(cur.v[i]) - 1] == '/' ? "" : "/", comp);
        if (sb_dir_exists(joined) || sb_file_exists(joined)) slist_push(&next, joined);
        else slist_push(&next, joined); /* existence checked on the final pass */
        continue;
      }
      list_matches(cur.v[i], &wp, &next);
    }
    cur = next;
  }

  int produced = 0;
  size_t pat_len = strlen(pat);
  int want_slash = pat_len > 0 && pat[pat_len - 1] == '/';
  for (int i = 0; i < cur.n; i++) {
    const char *cand = cur.v[i];
    if (cand[0] == 0) continue;
    /* Strip the trailing slash introduced for roots when nothing follows. */
    char *clean = sb_strdup(cand);
    size_t cl = strlen(clean);
    if (cl > 3 && clean[cl - 1] == '/') clean[cl - 1] = 0;
    if (want_slash) {
      /* glob 尾斜杠：只匹配目录，并保留尾斜杠。 */
      if (!sb_dir_exists(clean)) continue;
      char *withslash = sb_strfmt("%s/", clean);
      field_push(out, withslash, NULL, strlen(withslash), 1);
      produced++;
      continue;
    }
    if (!sb_file_exists(clean) && !sb_dir_exists(clean)) continue;
    if (strchr(pat, '/') == NULL && strchr(pat, '\\') == NULL) {
      /* keep relative form */
    }
    field_push(out, sb_strdup(clean), NULL, strlen(clean), 1);
    produced++;
  }
  if (produced > 1) {
    /* Sort the tail we just appended. */
    qsort(out->v + (out->n - produced), (size_t)produced, sizeof(Field), field_cmp);
  }
  return produced;
}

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
    if (m != NULL && m[i] != Q_NONE) continue;
    if (s[i] == '*' || s[i] == '?') return 1;
    /* 未闭合的 `[` 是普通字符（bash 同）：`[` 作为 test 命令名时不能触发
     * 目录枚举，否则每次循环都要扫一遍 cwd。 */
    if (s[i] == '[') {
      for (size_t j = i + 1; j < n; j++) {
        if (m != NULL && m[j] != Q_NONE) continue;
        if (s[j] == ']') return 1;
      }
    }
  }
  return 0;
}

static int word_is_array_at_all(const Word *w) {
  if (w->len < 8 || w->q[0] != Q_DQ) return 0;
  size_t i = 0, j = w->len;
  if (w->s[i] != '"') return 0;
  i++;
  if (j < 2 || w->s[j - 1] != '"') return 0;
  j--;
  if (j - i < 6 || w->s[i] != '$' || w->s[i + 1] != '{') return 0;
  const char *in = w->s + i + 2;
  size_t il = j - (i + 2);
  if (il < 4) return 0;
  return in[il - 1] == '}' && in[il - 2] == ']'
      && (in[il - 3] == '@' || in[il - 3] == '*') && in[il - 4] == '[';
}

void sb_expand_word(Shell *sh, const Word *w, FieldList *out) {
  /* Fast path: a plain literal word (no expansion, splitting or glob). */
  int plain = 1;
  for (size_t i = 0; i < w->len; i++) {
    unsigned char q = w->q[i];
    char c = w->s[i];
    if (q != Q_NONE) { plain = 0; break; }
    if (c == '$' || c == '`' || c == '~' || c == '*' || c == '?' || c == '[' || c == '{') { plain = 0; break; }
  }
  if (plain) {
    field_push(out, sb_strdup(w->s), NULL, w->len, 1);
    return;
  }
  /* `"$@"` with no positional parameters yields zero fields, not one. */
  if (w->len == 2 && w->s[0] == '$' && w->s[1] == '@' && w->q[0] == Q_DQ && sh->npos == 0) return;

  Sbuf v, m;
  sbuf_init(&v);
  sbuf_init(&m);
  expand_core(sh, w, &v, &m);
  if (v.len == 0) {
    if (w->quoted && !word_is_array_at_all(w)) field_push(out, sb_strdup(""), NULL, 0, 1);
    free(v.p); free(m.p);
    return;
  }

  /* 大括号展开发生在字段切分之前：x{a,b} 先变成 xa、xb，再各自切分/glob。 */
  FieldList be;
  fields_init(&be);
  brace_expand_rec(v.p == NULL ? "" : v.p, v.len, (const unsigned char *)m.p, &be, 0);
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
    if (word_has_glob_chars(f->v, f->len, f->m)) {
      FieldList g;
      fields_init(&g);
      int count = sb_glob_expand(sh, f->v, f->m, &g);
      if (count > 0) {
        for (int k = 0; k < g.n; k++) field_push(out, g.v[k].v, NULL, g.v[k].len, 1);
        continue;
      }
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
    if (quoted && (c == '*' || c == '?' || c == '[' || c == '\\')) sbuf_addc(&e, '\\');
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

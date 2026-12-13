#include "sb.h"
#include <string.h>
#include <stdlib.h>

/* ------------------------------------------------------------------------
 * Small ERE engine (Thompson NFA).  Supports . * + ? {m,n} [] [^] () | ^ $
 * and backslash escapes (no backreferences).
 * ------------------------------------------------------------------------ */

typedef struct { unsigned char bits[32]; int neg; } Class;

enum { I_CHAR, I_ANY, I_CLASS, I_SPLIT, I_JMP, I_MATCH, I_BOL, I_EOL };

typedef struct { int op; unsigned char c; Class *cls; int x, y; } Inst;

typedef struct { Inst *code; int n, cap; } Prog;

/* parser cursor */
typedef struct {
  const char *pat;
  size_t i, n;
  int err;
} Parser;

static void ensure(Prog *p, int extra) {
  if (p->n + extra < p->cap) return;
  int cap = p->cap == 0 ? 32 : p->cap;
  while (cap < p->n + extra) cap *= 2;
  Inst *next = (Inst *)sb_alloc(sizeof(Inst) * (size_t)cap);
  if (p->n > 0) memcpy(next, p->code, sizeof(Inst) * (size_t)p->n);
  p->code = next;
  p->cap = cap;
}

static int emit(Prog *p, int op, unsigned char c, Class *cls, int x, int y) {
  ensure(p, 1);
  Inst *in = &p->code[p->n];
  in->op = op; in->c = c; in->cls = cls; in->x = x; in->y = y;
  return p->n++;
}

static void copy_prog(Prog *dst, Prog *src, int base) {
  ensure(dst, src->n);
  for (int i = 0; i < src->n; i++) {
    Inst cp = src->code[i];
    if (cp.op == I_SPLIT || cp.op == I_JMP) {
      if (cp.x >= 0 && cp.x <= src->n) cp.x += base;
      if (cp.y >= 0 && cp.y <= src->n) cp.y += base;
    }
    dst->code[dst->n++] = cp;
  }
}

static void set_bit(Class *cls, unsigned char c) { cls->bits[c >> 3] |= (unsigned char)(1u << (c & 7)); }
static int has_bit(Class *cls, unsigned char c) { return (cls->bits[c >> 3] >> (c & 7)) & 1; }

static void posix_class_bits(Class *cls, const char *name, size_t n) {
  if (n == 5 && memcmp(name, "alpha", 5) == 0) {
    for (int k = 'a'; k <= 'z'; k++) set_bit(cls, (unsigned char)k);
    for (int k = 'A'; k <= 'Z'; k++) set_bit(cls, (unsigned char)k);
  } else if (n == 5 && memcmp(name, "digit", 5) == 0) {
    for (int k = '0'; k <= '9'; k++) set_bit(cls, (unsigned char)k);
  } else if (n == 5 && memcmp(name, "alnum", 5) == 0) {
    for (int k = 'a'; k <= 'z'; k++) set_bit(cls, (unsigned char)k);
    for (int k = 'A'; k <= 'Z'; k++) set_bit(cls, (unsigned char)k);
    for (int k = '0'; k <= '9'; k++) set_bit(cls, (unsigned char)k);
  } else if (n == 5 && memcmp(name, "space", 5) == 0) {
    set_bit(cls, ' '); set_bit(cls, '\t'); set_bit(cls, '\n'); set_bit(cls, '\r'); set_bit(cls, '\f'); set_bit(cls, '\v');
  } else if (n == 5 && memcmp(name, "upper", 5) == 0) {
    for (int k = 'A'; k <= 'Z'; k++) set_bit(cls, (unsigned char)k);
  } else if (n == 5 && memcmp(name, "lower", 5) == 0) {
    for (int k = 'a'; k <= 'z'; k++) set_bit(cls, (unsigned char)k);
  } else if (n == 5 && memcmp(name, "blank", 5) == 0) {
    set_bit(cls, ' '); set_bit(cls, '\t');
  } else if (n == 5 && memcmp(name, "punct", 5) == 0) {
    for (int k = 33; k <= 126; k++) {
      if ((k >= 'a' && k <= 'z') || (k >= 'A' && k <= 'Z') || (k >= '0' && k <= '9')) continue;
      set_bit(cls, (unsigned char)k);
    }
  } else if (n == 6 && memcmp(name, "xdigit", 6) == 0) {
    for (int k = '0'; k <= '9'; k++) set_bit(cls, (unsigned char)k);
    for (int k = 'a'; k <= 'f'; k++) set_bit(cls, (unsigned char)k);
    for (int k = 'A'; k <= 'F'; k++) set_bit(cls, (unsigned char)k);
  } else if (n == 5 && memcmp(name, "cntrl", 5) == 0) {
    for (int k = 0; k < 32; k++) set_bit(cls, (unsigned char)k);
    set_bit(cls, 127);
  } else if (n == 5 && memcmp(name, "graph", 5) == 0) {
    for (int k = 33; k <= 126; k++) set_bit(cls, (unsigned char)k);
  } else if (n == 5 && memcmp(name, "print", 5) == 0) {
    for (int k = 32; k <= 126; k++) set_bit(cls, (unsigned char)k);
  }
}

static Class *parse_class(Parser *ps) {
  Class *cls = (Class *)sb_alloc(sizeof(Class));
  ps->i++;
  if (ps->i < ps->n && ps->pat[ps->i] == '^') { cls->neg = 1; ps->i++; }
  int first = 1;
  while (ps->i < ps->n) {
    char c = ps->pat[ps->i];
    if (c == ']' && !first) { ps->i++; return cls; }
    first = 0;
    /* POSIX 字符类：[[:alpha:]] / [[:digit:]] … */
    if (c == '[' && ps->i + 1 < ps->n && ps->pat[ps->i + 1] == ':') {
      size_t j = ps->i + 2;
      while (j + 1 < ps->n && !(ps->pat[j] == ':' && ps->pat[j + 1] == ']')) j++;
      if (j + 1 < ps->n) {
        posix_class_bits(cls, ps->pat + ps->i + 2, j - (ps->i + 2));
        ps->i = j + 2;
        continue;
      }
    }
    if (c == '\\' && ps->i + 1 < ps->n) {
      c = ps->pat[ps->i + 1];
      ps->i += 2;
      set_bit(cls, (unsigned char)c);
      continue;
    }
    if (ps->i + 2 < ps->n && ps->pat[ps->i + 1] == '-' && ps->pat[ps->i + 2] != ']') {
      unsigned char lo = (unsigned char)c;
      unsigned char hi = (unsigned char)ps->pat[ps->i + 2];
      for (unsigned v = lo; v <= hi; v++) set_bit(cls, (unsigned char)v);
      ps->i += 3;
      continue;
    }
    set_bit(cls, (unsigned char)c);
    ps->i++;
  }
  ps->err = 1;
  return cls;
}

static void parse_alt_into(Prog *dst, Parser *ps);

static Prog *parse_atom(Parser *ps) {
  Prog *p = (Prog *)sb_alloc(sizeof(Prog));
  if (ps->i >= ps->n) return p;
  char c = ps->pat[ps->i];
  if (c == '(') {
    ps->i++;
    parse_alt_into(p, ps);
    if (ps->i < ps->n && ps->pat[ps->i] == ')') ps->i++;
    else ps->err = 1;
    return p;
  }
  if (c == '.') { ps->i++; emit(p, I_ANY, 0, NULL, 0, 0); return p; }
  if (c == '[') { Class *cls = parse_class(ps); emit(p, I_CLASS, 0, cls, 0, 0); return p; }
  if (c == '^') { ps->i++; emit(p, I_BOL, 0, NULL, 0, 0); return p; }
  if (c == '$') { ps->i++; emit(p, I_EOL, 0, NULL, 0, 0); return p; }
  if (c == '\\') {
    if (ps->i + 1 >= ps->n) { ps->err = 1; return p; }
    char d = ps->pat[ps->i + 1];
    ps->i += 2;
    if (d == 'n') { emit(p, I_CHAR, '\n', NULL, 0, 0); return p; }
    if (d == 't') { emit(p, I_CHAR, '\t', NULL, 0, 0); return p; }
    if (d == 'r') { emit(p, I_CHAR, '\r', NULL, 0, 0); return p; }
    if (d == 'w' || d == 's' || d == 'd') {
      Class *cls = (Class *)sb_alloc(sizeof(Class));
      if (d == 'w') {
        for (int k = 'a'; k <= 'z'; k++) set_bit(cls, (unsigned char)k);
        for (int k = 'A'; k <= 'Z'; k++) set_bit(cls, (unsigned char)k);
        for (int k = '0'; k <= '9'; k++) set_bit(cls, (unsigned char)k);
        set_bit(cls, '_');
      } else if (d == 'd') {
        for (int k = '0'; k <= '9'; k++) set_bit(cls, (unsigned char)k);
      } else {
        set_bit(cls, ' '); set_bit(cls, '\t'); set_bit(cls, '\n'); set_bit(cls, '\r');
      }
      emit(p, I_CLASS, 0, cls, 0, 0);
      return p;
    }
    emit(p, I_CHAR, (unsigned char)d, NULL, 0, 0);
    return p;
  }
  ps->i++;
  emit(p, I_CHAR, (unsigned char)c, NULL, 0, 0);
  return p;
}

static void append_atom(Prog *dst, Prog *atom) {
  int base = dst->n;
  copy_prog(dst, atom, base);
}

static void parse_repeat(Prog *dst, Parser *ps) {
  if (ps->i >= ps->n || ps->pat[ps->i] == '|' || ps->pat[ps->i] == ')') return;
  Prog *atom = parse_atom(ps);
  char q = ps->i < ps->n ? ps->pat[ps->i] : 0;
  if (q == '*') {
    ps->i++;
    int split = emit(dst, I_SPLIT, 0, NULL, 0, 0);
    int base = dst->n;
    copy_prog(dst, atom, base);
    int jmp = emit(dst, I_JMP, 0, NULL, split, 0);
    dst->code[split].x = base;
    dst->code[split].y = jmp + 1;
    return;
  }
  if (q == '+') {
    ps->i++;
    int base = dst->n;
    copy_prog(dst, atom, base);
    int split = emit(dst, I_SPLIT, 0, NULL, base, 0);
    dst->code[split].y = split + 1;
    return;
  }
  if (q == '?') {
    ps->i++;
    int split = emit(dst, I_SPLIT, 0, NULL, 0, 0);
    int base = dst->n;
    copy_prog(dst, atom, base);
    dst->code[split].x = base;
    dst->code[split].y = dst->n;
    return;
  }
  if (q == '{') {
    size_t j = ps->i + 1;
    int lo = 0, hi = -1, seen = 0;
    while (j < ps->n && ps->pat[j] >= '0' && ps->pat[j] <= '9') { lo = lo * 10 + (ps->pat[j] - '0'); j++; seen = 1; }
    if (j < ps->n && ps->pat[j] == ',') {
      j++;
      if (j < ps->n && ps->pat[j] >= '0' && ps->pat[j] <= '9') {
        hi = 0;
        while (j < ps->n && ps->pat[j] >= '0' && ps->pat[j] <= '9') { hi = hi * 10 + (ps->pat[j] - '0'); j++; }
      }
    } else {
      hi = lo;
    }
    if (seen && j < ps->n && ps->pat[j] == '}') {
      ps->i = j + 1;
      for (int k = 0; k < lo; k++) append_atom(dst, atom);
      if (hi < 0) {
        int split = emit(dst, I_SPLIT, 0, NULL, 0, 0);
        int base = dst->n;
        copy_prog(dst, atom, base);
        int jmp = emit(dst, I_JMP, 0, NULL, split, 0);
        dst->code[split].x = base;
        dst->code[split].y = jmp + 1;
      } else {
        for (int k = lo; k < hi; k++) {
          int split = emit(dst, I_SPLIT, 0, NULL, 0, 0);
          int base = dst->n;
          copy_prog(dst, atom, base);
          dst->code[split].x = base;
          dst->code[split].y = dst->n;
        }
      }
      return;
    }
  }
  append_atom(dst, atom);
}

static void parse_concat_into(Prog *dst, Parser *ps) {
  while (ps->i < ps->n) {
    char c = ps->pat[ps->i];
    if (c == '|' || c == ')') break;
    parse_repeat(dst, ps);
  }
}

static void parse_alt_into(Prog *dst, Parser *ps) {
  Prog *left = (Prog *)sb_alloc(sizeof(Prog));
  parse_concat_into(left, ps);
  if (ps->i < ps->n && ps->pat[ps->i] == '|') {
    ps->i++;
    Prog *right = (Prog *)sb_alloc(sizeof(Prog));
    parse_alt_into(right, ps);
    int split = emit(dst, I_SPLIT, 0, NULL, 0, 0);
    int lbase = dst->n;
    copy_prog(dst, left, lbase);
    int jmp = emit(dst, I_JMP, 0, NULL, 0, 0);
    int rbase = dst->n;
    copy_prog(dst, right, rbase);
    dst->code[split].x = lbase;
    dst->code[split].y = rbase;
    dst->code[jmp].x = dst->n;
    return;
  }
  int base = dst->n;
  copy_prog(dst, left, base);
}

static Prog *re_compile(const char *pat, int icase, int *ok) {
  (void)icase;
  Parser ps;
  ps.pat = pat;
  ps.i = 0;
  ps.n = strlen(pat);
  ps.err = 0;
  Prog *root = (Prog *)sb_alloc(sizeof(Prog));
  parse_alt_into(root, &ps);
  emit(root, I_MATCH, 0, NULL, 0, 0);
  *ok = !ps.err;
  return root;
}

/* ---------------------------------------------------------- simulation */

typedef struct { int *v; int n, cap; } IntList;

static void il_add(IntList *l, int v) {
  for (int i = 0; i < l->n; i++) if (l->v[i] == v) return;
  if (l->n + 1 >= l->cap) {
    int cap = l->cap == 0 ? 32 : l->cap * 2;
    int *next = (int *)sb_alloc(sizeof(int) * (size_t)cap);
    if (l->n > 0) memcpy(next, l->v, sizeof(int) * (size_t)l->n);
    l->v = next;
    l->cap = cap;
  }
  l->v[l->n++] = v;
}

static void add_thread(Prog *re, IntList *l, int pc, const char *s, size_t pos) {
  for (;;) {
    Inst *in = &re->code[pc];
    if (in->op == I_JMP) { pc = in->x; continue; }
    if (in->op == I_SPLIT) {
      add_thread(re, l, in->x, s, pos);
      pc = in->y;
      continue;
    }
    if (in->op == I_BOL) {
      if (pos == 0) { pc++; continue; }
      return;
    }
    if (in->op == I_EOL) {
      if (s[pos] == 0) { pc++; continue; }
      return;
    }
    il_add(l, pc);
    return;
  }
}

static unsigned char lowc(unsigned char c) { return (unsigned char)((c >= 'A' && c <= 'Z') ? c + 32 : c); }
static unsigned char upc(unsigned char c) { return (unsigned char)((c >= 'a' && c <= 'z') ? c - 32 : c); }

static int step_ok(Inst *in, unsigned char c, int icase) {
  if (in->op == I_CHAR) return icase ? lowc(in->c) == lowc(c) : in->c == c;
  if (in->op == I_ANY) return c != 0;
  if (in->op == I_CLASS) {
    int bit = has_bit(in->cls, c);
    if (!bit && icase) bit = has_bit(in->cls, lowc(c)) || has_bit(in->cls, upc(c));
    return in->cls->neg ? !bit : bit;
  }
  return 0;
}

static int run_from(Prog *re, const char *s, size_t start, int icase) {
  IntList cur = { 0 }, next = { 0 };
  add_thread(re, &cur, 0, s, start);
  int best = -1;
  for (size_t pos = start; ; pos++) {
    for (int i = 0; i < cur.n; i++) {
      Inst *in = &re->code[cur.v[i]];
      /* POSIX 最左最长：命中后继续跑，取更长的结束位置。 */
      if (in->op == I_MATCH) { best = (int)pos; continue; }
      if (s[pos] != 0 && step_ok(in, (unsigned char)s[pos], icase)) {
        add_thread(re, &next, cur.v[i] + 1, s, pos + 1);
      }
    }
    if (s[pos] == 0) break;
    IntList t = cur; cur = next; next = t;
    next.n = 0;
    if (cur.n == 0) break;
  }
  return best;
}

int sb_match_ere_span(const char *pat, const char *s, int icase, size_t *so, size_t *eo) {
  int ok = 1;
  Prog *re = re_compile(pat, icase, &ok);
  if (!ok) return 0;
  int anchored = re->n > 0 && re->code[0].op == I_BOL;
  for (size_t start = 0; ; start++) {
    int end = run_from(re, s, start, icase);
    if (end >= 0) {
      if (so != NULL) *so = start;
      if (eo != NULL) *eo = (size_t)end;
      return 1;
    }
    if (anchored || s[start] == 0) break;
  }
  return 0;
}

int sb_match_ere(const char *pat, const char *s, int icase) {
  return sb_match_ere_span(pat, s, icase, NULL, NULL);
}

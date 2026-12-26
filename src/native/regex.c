#include "sb.h"
#include <string.h>
#include <stdlib.h>

/* ------------------------------------------------------------------------
 * ERE engine with capture groups, backreferences and the GNU escapes
 * (\w \s \d \b \B \< \> \` \').
 *
 * A pattern compiles into a flat Thompson NFA program. A Pike VM runs it:
 * prioritised thread lists where every thread carries a capture vector, so
 * the cost is O(len * prog) with no recursion and no backtracking blow-up.
 * The leftmost start wins, among those the longest overall match;
 * subexpressions follow alternative order, as in GNU sed and bash.
 * In a UTF-8 locale `.` and negated classes consume one character.
 * ------------------------------------------------------------------------ */

#define RE_MAX_PROG 65536
#define RE_MAX_GROUPS 32
#define RE_MAX_POOL (4u << 20)

/* POSIX classes that need the Unicode table for multi-byte characters. */
enum { P_ALPHA = 1, P_DIGIT, P_ALNUM, P_SPACE, P_UPPER, P_LOWER, P_BLANK, P_PUNCT, P_XDIGIT, P_CNTRL,
       P_GRAPH, P_PRINT, P_WORD, P_ASCII };
typedef struct { unsigned char bits[32]; int neg; char **mb; int nmb; unsigned posix; } Class;

enum { I_CHAR, I_ANY, I_CLASS, I_SPLIT, I_JMP, I_MATCH, I_BOL, I_EOL,
       I_BOUND,   /* x: 1 word boundary, 0 none, 2 word start, 3 word end */
       I_BUF,     /* x: 0 buffer start, 1 buffer end */
       I_BREF,    /* x: group index */
       I_SAVE };  /* x: capture slot, 2g start, 2g+1 end */

typedef struct { int op; unsigned char c; Class *cls; int x, y; } Inst;
typedef struct { Inst *code; int n, cap, groups, bref, anchored; unsigned long long refmask; } Prog;

typedef struct { const char *pat; size_t i, n; int err, depth, groups, bref, utf8; } Parser;

static void ensure(Prog *p, int extra) {
  if (p->n + extra <= p->cap) return;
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
static void range(Class *cls, int lo, int hi) { for (int k = lo; k <= hi; k++) set_bit(cls, (unsigned char)k); }

/* A UTF-8 character inside brackets is kept as a whole member. */
static void add_mb(Class *cls, const char *s, size_t n) {
  char **mb = (char **)sb_alloc(sizeof(char *) * (size_t)(cls->nmb + 1));
  if (cls->nmb > 0) memcpy(mb, cls->mb, sizeof(char *) * (size_t)cls->nmb);
  mb[cls->nmb++] = sb_strndup(s, n);
  cls->mb = mb;
}

static int class_posix(Class *cls, const char *name, size_t n) {
  static const char *const names[] = { "alpha", "digit", "alnum", "space", "upper", "lower", "blank", "punct",
                                       "xdigit", "cntrl", "graph", "print", "word", "ascii", NULL };
  int k;
  for (k = 0; names[k] != NULL; k++) if (strlen(names[k]) == n && memcmp(names[k], name, n) == 0) break;
  if (k >= 14) return 0;
  cls->posix |= 1u << k;
  switch (k) {
    case 0: range(cls, 'a', 'z'); range(cls, 'A', 'Z'); break;
    case 1: range(cls, '0', '9'); break;
    case 2: range(cls, 'a', 'z'); range(cls, 'A', 'Z'); range(cls, '0', '9'); break;
    case 3: set_bit(cls, ' '); range(cls, '\t', '\r'); break;
    case 4: range(cls, 'A', 'Z'); break;
    case 5: range(cls, 'a', 'z'); break;
    case 6: set_bit(cls, ' '); set_bit(cls, '\t'); break;
    case 7: for (int c = 33; c <= 126; c++) {
        if ((c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || (c >= '0' && c <= '9')) continue;
        set_bit(cls, (unsigned char)c);
      } break;
    case 8: range(cls, '0', '9'); range(cls, 'a', 'f'); range(cls, 'A', 'F'); break;
    case 9: range(cls, 0, 31); set_bit(cls, 127); break;
    case 10: range(cls, 33, 126); break;
    case 11: range(cls, 32, 126); break;
    case 12: range(cls, 'a', 'z'); range(cls, 'A', 'Z'); range(cls, '0', '9'); set_bit(cls, '_'); break;
    case 13: range(cls, 0, 127); break;
  }
  return 1;
}

static Class *new_class(void) {
  Class *cls = (Class *)sb_alloc(sizeof(Class));
  memset(cls, 0, sizeof(*cls));
  return cls;
}

static Class *parse_class(Parser *ps) {
  Class *cls = new_class();
  ps->i++;
  if (ps->i < ps->n && ps->pat[ps->i] == '^') { cls->neg = 1; ps->i++; }
  int first = 1;
  while (ps->i < ps->n) {
    char c = ps->pat[ps->i];
    if (c == ']' && !first) { ps->i++; return cls; }
    first = 0;
    /* [[:alpha:]], [.x.] and [=x=] */
    if (c == '[' && ps->i + 1 < ps->n && (ps->pat[ps->i + 1] == ':' || ps->pat[ps->i + 1] == '.' || ps->pat[ps->i + 1] == '=')) {
      char kind = ps->pat[ps->i + 1];
      size_t j = ps->i + 2;
      while (j + 1 < ps->n && !(ps->pat[j] == kind && ps->pat[j + 1] == ']')) j++;
      if (j + 1 < ps->n) {
        size_t len = j - (ps->i + 2);
        if (kind == ':') { if (!class_posix(cls, ps->pat + ps->i + 2, len)) ps->err = 1; }
        else if (len == 0) ps->err = 1;
        else for (size_t k = 0; k < len; k++) set_bit(cls, (unsigned char)ps->pat[ps->i + 2 + k]);
        ps->i = j + 2;
        continue;
      }
    }
    if (c == '\\' && ps->i + 1 < ps->n) {
      unsigned char d = (unsigned char)ps->pat[ps->i + 1];
      ps->i += 2;
      if (d == 'n') d = '\n'; else if (d == 't') d = '\t'; else if (d == 'r') d = '\r';
      else if (d == 'f') d = '\f'; else if (d == 'v') d = '\v'; else if (d == 'a') d = '\a';
      set_bit(cls, d);
      continue;
    }
    if (ps->utf8 && (unsigned char)c >= 0x80) {
      size_t j = ps->i + 1;
      while (j < ps->n && ((unsigned char)ps->pat[j] & 0xC0) == 0x80) j++;
      add_mb(cls, ps->pat + ps->i, j - ps->i);
      ps->i = j;
      continue;
    }
    if (ps->i + 2 < ps->n && ps->pat[ps->i + 1] == '-' && ps->pat[ps->i + 2] != ']') {
      unsigned char lo = (unsigned char)c;
      unsigned char hi = (unsigned char)ps->pat[ps->i + 2];
      if (lo > hi) { ps->err = 1; return cls; }
      range(cls, lo, hi);
      ps->i += 3;
      continue;
    }
    set_bit(cls, (unsigned char)c);
    ps->i++;
  }
  ps->err = 1;
  return cls;
}

static unsigned char lowc(unsigned char c) { return (unsigned char)((c >= 'A' && c <= 'Z') ? c + 32 : c); }
static unsigned char upc(unsigned char c) { return (unsigned char)((c >= 'a' && c <= 'z') ? c - 32 : c); }

int sb_word_byte(unsigned char c) {
  return (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || (c >= '0' && c <= '9') || c == '_';
}

static void parse_alt_into(Prog *dst, Parser *ps);

static Prog *new_prog(void) {
  Prog *p = (Prog *)sb_alloc(sizeof(Prog));
  p->code = NULL; p->n = p->cap = 0;
  return p;
}

static Prog *parse_atom(Parser *ps) {
  Prog *p = new_prog();
  if (ps->i >= ps->n) return p;
  char c = ps->pat[ps->i];
  if (c == '(') {
    ps->i++;
    if (ps->groups >= RE_MAX_GROUPS) { ps->err = 1; return p; }
    int g = ++ps->groups;   /* index 0 is the whole match */
    emit(p, I_SAVE, 0, NULL, 2 * g, 0);
    parse_alt_into(p, ps);
    if (ps->i < ps->n && ps->pat[ps->i] == ')') ps->i++;
    else ps->err = 1;
    emit(p, I_SAVE, 0, NULL, 2 * g + 1, 0);
    return p;
  }
  if (c == '.') { ps->i++; emit(p, I_ANY, 0, NULL, 0, 0); return p; }
  if (c == '[') { emit(p, I_CLASS, 0, parse_class(ps), 0, 0); return p; }
  if (c == '^') { ps->i++; emit(p, I_BOL, 0, NULL, 0, 0); return p; }
  if (c == '$') { ps->i++; emit(p, I_EOL, 0, NULL, 0, 0); return p; }
  if (c == '\\') {
    if (ps->i + 1 >= ps->n) { ps->i++; ps->err = 1; return p; }
    char d = ps->pat[ps->i + 1];
    ps->i += 2;
    switch (d) {
      case 'n': emit(p, I_CHAR, '\n', NULL, 0, 0); return p;
      case 't': emit(p, I_CHAR, '\t', NULL, 0, 0); return p;
      case 'r': emit(p, I_CHAR, '\r', NULL, 0, 0); return p;
      case 'f': emit(p, I_CHAR, '\f', NULL, 0, 0); return p;
      case 'v': emit(p, I_CHAR, '\v', NULL, 0, 0); return p;
      case 'a': emit(p, I_CHAR, '\a', NULL, 0, 0); return p;
      case 'e': emit(p, I_CHAR, 27, NULL, 0, 0); return p;
      case 'b': emit(p, I_BOUND, 0, NULL, 1, 0); return p;
      case 'B': emit(p, I_BOUND, 0, NULL, 0, 0); return p;
      case '<': emit(p, I_BOUND, 0, NULL, 2, 0); return p;
      case '>': emit(p, I_BOUND, 0, NULL, 3, 0); return p;
      case '`': emit(p, I_BUF, 0, NULL, 0, 0); return p;
      case '\'': emit(p, I_BUF, 0, NULL, 1, 0); return p;
      case 'w': case 'W': case 's': case 'S': case 'd': case 'D': {
        Class *cls = new_class();
        if (d == 'w' || d == 'W') { range(cls, 'a', 'z'); range(cls, 'A', 'Z'); range(cls, '0', '9'); set_bit(cls, '_'); cls->posix = 1u << 12; }
        else if (d == 'd' || d == 'D') { range(cls, '0', '9'); cls->posix = 1u << 1; }
        else { set_bit(cls, ' '); range(cls, '\t', '\r'); cls->posix = 1u << 3; }
        cls->neg = (d == 'W' || d == 'S' || d == 'D');
        emit(p, I_CLASS, 0, cls, 0, 0);
        return p;
      }
      default:
        if (d >= '1' && d <= '9') { ps->bref = 1; emit(p, I_BREF, 0, NULL, d - '0', 0); return p; }
        emit(p, I_CHAR, (unsigned char)d, NULL, 0, 0);
        return p;
    }
  }
  ps->i++;
  emit(p, I_CHAR, (unsigned char)c, NULL, 0, 0);
  return p;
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
    while (j < ps->n && ps->pat[j] >= '0' && ps->pat[j] <= '9') { if (lo > 3276) { ps->err = 1; return; } lo = lo * 10 + (ps->pat[j] - '0'); j++; seen = 1; }
    if (j < ps->n && ps->pat[j] == ',') {
      j++;
      if (j < ps->n && ps->pat[j] >= '0' && ps->pat[j] <= '9') {
        hi = 0;
        while (j < ps->n && ps->pat[j] >= '0' && ps->pat[j] <= '9') { if (hi > 3276) { ps->err = 1; return; } hi = hi * 10 + (ps->pat[j] - '0'); j++; }
      }
    } else {
      hi = lo;
    }
    if (seen && j < ps->n && ps->pat[j] == '}') {
      if (lo > 32767 || hi > 32767 || (hi >= 0 && hi < lo) ||
          (long long)(atom->n + 1) * (hi < 0 ? lo + 1 : hi) + dst->n > RE_MAX_PROG) {
        ps->err = 1; return;
      }
      ps->i = j + 1;
      for (int k = 0; k < lo; k++) copy_prog(dst, atom, dst->n);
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
  copy_prog(dst, atom, dst->n);
}

static void parse_concat_into(Prog *dst, Parser *ps) {
  while (ps->i < ps->n) {
    char c = ps->pat[ps->i];
    if (c == '|' || c == ')') break;
    parse_repeat(dst, ps);
    if (ps->err || dst->n > RE_MAX_PROG) { ps->err = 1; return; }
  }
}

static void parse_alt_into(Prog *dst, Parser *ps) {
  if (ps->err || ++ps->depth > 256) { ps->err = 1; return; }
  Prog *left = new_prog();
  parse_concat_into(left, ps);
  if (ps->err) return;
  if (ps->i < ps->n && ps->pat[ps->i] == '|') {
    ps->i++;
    Prog *right = new_prog();
    parse_alt_into(right, ps);
    if (ps->err || left->n + right->n > RE_MAX_PROG - 2) { ps->err = 1; return; }
    ps->depth--;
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
  ps->depth--;
  copy_prog(dst, left, dst->n);
}

/* True when every path from `pc` must pass ^ or \` before consuming input. */
static int anchored_from(const Prog *p, int pc, int depth) {
  if (depth > 64 || pc < 0 || pc >= p->n) return 0;
  Inst *in = &p->code[pc];
  if (in->op == I_BOL || (in->op == I_BUF && in->x == 0)) return 1;
  if (in->op == I_JMP) return anchored_from(p, in->x, depth + 1);
  if (in->op == I_SAVE) return anchored_from(p, pc + 1, depth + 1);
  if (in->op == I_SPLIT) return anchored_from(p, in->x, depth + 1) && anchored_from(p, in->y, depth + 1);
  return 0;
}

/* UTF-8 semantics follow the locale the process started with. */
static int re_utf8_mode(void) {
  static int mode = -1;
  if (mode < 0) {
    const char *v = sb_getenv("LC_ALL");
    if (v == NULL || !*v) v = sb_getenv("LC_CTYPE");
    if (v == NULL || !*v) v = sb_getenv("LANG");
    mode = 0;
    for (; v != NULL && *v != 0; v++) {
      if (lowc((unsigned char)v[0]) == 'u' && lowc((unsigned char)v[1]) == 't' && lowc((unsigned char)v[2]) == 'f') {
        char c = v[3];
        if (c == '8' || (c == '-' && v[4] == '8')) mode = 1;
      }
    }
  }
  return mode;
}

static Prog *re_compile(const char *pat, int *ok) {
  Parser ps;
  ps.pat = pat;
  ps.i = 0;
  ps.n = strlen(pat);
  ps.err = ps.depth = ps.groups = ps.bref = 0;
  ps.utf8 = re_utf8_mode();
  Prog *root = new_prog();
  root->groups = root->bref = root->anchored = 0;
  root->refmask = 0;
  parse_alt_into(root, &ps);
  emit(root, I_MATCH, 0, NULL, 0, 0);
  *ok = !ps.err && ps.i == ps.n;
  if (!*ok) return root;
  root->groups = ps.groups;
  root->bref = ps.bref;
  for (int i = 0; i < root->n; i++) {
    Inst *in = &root->code[i];
    /* A backreference to a group the pattern never defines cannot match. */
    if (in->op == I_BREF) {
      if (in->x > ps.groups) { *ok = 0; return root; }
      root->refmask |= 1ULL << in->x;
    }
  }
  root->anchored = anchored_from(root, 0, 0);
  return root;
}

/* ---------------------------------------------------------- simulation */

typedef struct { int pc, slot; unsigned char cont; unsigned char ref; size_t start; } Thread;
typedef struct { Thread *v; int n; } Threads;
typedef struct { int pc, slot; } Frame;

struct SbRegex {
  Prog *prog;
  int icase, utf8, cw;        /* cw: size_t entries per capture vector */
  size_t *caps;               /* pool in two alternating regions */
  int half, top, limit;
  Thread *a, *b;
  int tcap;
  Frame *stack;
  int scap;
  unsigned *seen, epoch;
  /* Programs with backreferences dedupe on (pc, referenced captures). */
  unsigned *hepoch; int *hpc, *hslot; int hmask;
  size_t *best;
};

static int word_char(SbRegex *r, const char *s);
static int word_before(SbRegex *r, const char *s, size_t pos);

SbRegex *sb_regex_compile(const char *pattern, int icase) {
  int ok;
  Prog *p = re_compile(pattern, &ok);
  if (!ok) return NULL;
  SbRegex *r = (SbRegex *)sb_alloc(sizeof(*r));
  memset(r, 0, sizeof(*r));
  r->prog = p;
  r->icase = icase;
  r->utf8 = re_utf8_mode();
  r->cw = 2 * (p->groups + 1);
  size_t entry = (size_t)r->cw * sizeof(size_t);
  int slots = p->bref ? 6 * p->n + 32 : (p->groups ? 3 * p->n + 32 : 4);
  if ((size_t)slots * entry > RE_MAX_POOL) slots = (int)(RE_MAX_POOL / entry);
  r->half = slots;
  r->caps = (size_t *)sb_alloc(entry * (size_t)(2 * slots));
  r->top = 1;
  r->limit = slots;
  for (int k = 0; k < r->cw; k++) r->caps[k] = (size_t)-1;   /* slot 0: nothing captured */
  r->tcap = (p->bref ? slots : p->n + 2) + 4;
  r->a = (Thread *)sb_alloc(sizeof(Thread) * (size_t)r->tcap);
  r->b = (Thread *)sb_alloc(sizeof(Thread) * (size_t)r->tcap);
  r->scap = 2 * p->n + 16;
  r->stack = (Frame *)sb_alloc(sizeof(Frame) * (size_t)r->scap);
  r->seen = (unsigned *)sb_alloc(sizeof(unsigned) * (size_t)p->n);
  memset(r->seen, 0, sizeof(unsigned) * (size_t)p->n);
  r->epoch = 1;   /* slot 0 and an empty `seen` belong to no epoch */
  if (p->bref) {
    int hcap = 256;
    while (hcap < 4 * slots) hcap *= 2;
    r->hmask = hcap - 1;
    r->hepoch = (unsigned *)sb_alloc(sizeof(unsigned) * (size_t)hcap);
    memset(r->hepoch, 0, sizeof(unsigned) * (size_t)hcap);
    r->hpc = (int *)sb_alloc(sizeof(int) * (size_t)hcap);
    r->hslot = (int *)sb_alloc(sizeof(int) * (size_t)hcap);
  }
  r->best = (size_t *)sb_alloc(entry);
  return r;
}

/* Number of slots a match reports: the whole match plus every group. */
int sb_regex_groups(SbRegex *r) { return r ? r->prog->groups + 1 : 0; }

static void next_epoch(SbRegex *r) {
  if (++r->epoch == 0) {
    memset(r->seen, 0, sizeof(unsigned) * (size_t)r->prog->n);
    if (r->hepoch) memset(r->hepoch, 0, sizeof(unsigned) * (size_t)(r->hmask + 1));
    r->epoch = 1;
  }
}

static int slot_clone(SbRegex *r, int slot) {
  if (r->top >= r->limit) return -1;
  int ns = r->top++;
  memcpy(r->caps + (size_t)ns * r->cw, r->caps + (size_t)slot * r->cw, sizeof(size_t) * (size_t)r->cw);
  return ns;
}

/* 0 marks the state as new, 1 reports a repeat. Only the captures that a
 * backreference reads can change the future of a thread. */
static int bref_seen(SbRegex *r, int pc, int slot) {
  const size_t *cv = r->caps + (size_t)slot * r->cw;
  size_t h = (size_t)pc * 2654435761u;
  unsigned long long m = r->prog->refmask;
  for (; m; m &= m - 1) {
    int g = 0;
    while (!((m >> g) & 1)) g++;
    h = (h ^ cv[2 * g]) * 1099511628211ULL;
    h = (h ^ cv[2 * g + 1]) * 1099511628211ULL;
  }
  int i = (int)(h & (size_t)r->hmask);
  for (int k = 0; k < 32; k++, i = (i + 1) & r->hmask) {
    if (r->hepoch[i] != r->epoch) {
      r->hepoch[i] = r->epoch;
      r->hpc[i] = pc;
      r->hslot[i] = slot;
      return 0;
    }
    if (r->hpc[i] == pc) {
      const size_t *ov = r->caps + (size_t)r->hslot[i] * r->cw;
      unsigned long long mm = r->prog->refmask;
      int same = 1;
      for (; mm; mm &= mm - 1) {
        int g = 0;
        while (!((mm >> g) & 1)) g++;
        if (ov[2 * g] != cv[2 * g] || ov[2 * g + 1] != cv[2 * g + 1]) { same = 0; break; }
      }
      if (same) return 1;
    }
  }
  return 1;
}

/* Capture vector for a thread moving on to the next position. */
static int carry(SbRegex *r, int slot) { return r->prog->groups ? slot_clone(r, slot) : slot; }

static void push_thread(Threads *list, int cap, int pc, int slot, unsigned char cont, unsigned char ref, size_t start) {
  if (list->n >= cap) return;
  Thread *t = &list->v[list->n++];
  t->pc = pc; t->slot = slot; t->cont = cont; t->ref = ref; t->start = start;
}

/* Follow epsilon transitions from (pc, slot); the first thread to reach a
 * node owns it for this position. `pos` is where the thread resumes. */
static void add_thread(SbRegex *r, Threads *list, int pc, int slot, size_t start, const char *s, size_t pos) {
  Frame *st = r->stack;
  int top = 1;
  st[0].pc = pc;
  st[0].slot = slot;
  while (top > 0) {
    pc = st[--top].pc;
    slot = st[top].slot;
    for (;;) {
      if (r->hmask ? bref_seen(r, pc, slot) : r->seen[pc] == r->epoch) break;
      if (!r->hmask) r->seen[pc] = r->epoch;
      Inst *in = &r->prog->code[pc];
      if (in->op == I_JMP) { pc = in->x; continue; }
      if (in->op == I_SPLIT) {
        if (top < r->scap) { st[top].pc = in->y; st[top].slot = slot; top++; }
        pc = in->x;
        continue;
      }
      if (in->op == I_BOL) { if (pos) break; pc++; continue; }
      if (in->op == I_EOL) { if (s[pos]) break; pc++; continue; }
      if (in->op == I_BUF) { if (in->x == 0 ? pos != 0 : s[pos] != 0) break; pc++; continue; }
      if (in->op == I_BOUND) {
        int before = pos && word_before(r, s, pos);
        int after = word_char(r, s + pos);
        int ok = in->x == 1 ? before != after : in->x == 0 ? before == after : in->x == 2 ? !before && after : before && !after;
        if (!ok) break;
        pc++;
        continue;
      }
      if (in->op == I_SAVE) {
        int ns = slot_clone(r, slot);
        if (ns < 0) break;
        slot = ns;
        r->caps[(size_t)ns * r->cw + (size_t)in->x] = pos;
        pc++;
        continue;
      }
      push_thread(list, r->tcap, pc, slot, 0, 0, start);
      break;
    }
  }
}

static int utf8_len(const char *s) {
  unsigned char c = (unsigned char)s[0];
  int n = c >= 0xC2 && c <= 0xDF ? 2 : c >= 0xE0 && c <= 0xEF ? 3 : c >= 0xF0 && c <= 0xF4 ? 4 : 1;
  for (int k = 1; k < n; k++) if (((unsigned char)s[k] & 0xC0) != 0x80) return 1;
  return n;
}

static unsigned utf8_cp(const char *s, int n) {
  if (n < 2) return (unsigned char)s[0];
  unsigned cp = (unsigned char)s[0] & (n == 2 ? 0x1F : n == 3 ? 0x0F : 0x07);
  for (int k = 1; k < n; k++) cp = cp << 6 | ((unsigned char)s[k] & 0x3F);
  return cp;
}

/* Windows carries the Unicode tables; borrowing them for characters outside
 * ASCII keeps the binary small. 0 when the character cannot be classified. */
static int wide_type(const char *s, int n, WORD *type) {
  unsigned cp = utf8_cp(s, n);
  wchar_t w[2];
  int wn = 1;
  if (cp >= 0x10000) {
    cp -= 0x10000;
    w[0] = (wchar_t)(0xD800 | (cp >> 10));
    w[1] = (wchar_t)(0xDC00 | (cp & 0x3FF));
    wn = 2;
  } else {
    w[0] = (wchar_t)cp;
  }
  return GetStringTypeW(CT_CTYPE1, w, wn, type) ? 1 : 0;
}

static int wide_alpha_digit(const char *s, int n, WORD want) {
  WORD t = 0;
  if (n == 4) return 1;   /* beyond BMP: CJK extensions and letter blocks */
  return wide_type(s, n, &t) && (t & want) != 0;
}

/* POSIX class membership of the UTF-8 character at s[0] (n bytes). */
static int wide_in_class(Class *cls, const char *s, int n) {
  if (!cls->posix) return 0;
  WORD t = 0;
  if (n == 4) t = C1_ALPHA;
  else if (!wide_type(s, n, &t)) return 0;
  unsigned m = cls->posix;
  int alpha = (t & C1_ALPHA) != 0, digit = (t & C1_DIGIT) != 0, cntrl = (t & C1_CNTRL) != 0;
  int space = (t & C1_SPACE) != 0;
  if (m & 0x01) { if (alpha) return 1; }                                   /* alpha */
  if (m & 0x02) { if (digit) return 1; }                                   /* digit */
  if (m & 0x04) { if (alpha || digit) return 1; }                          /* alnum */
  if (m & 0x08) { if (space) return 1; }                                   /* space */
  if (m & 0x10) { if (t & C1_UPPER) return 1; }                            /* upper */
  if (m & 0x20) { if (t & C1_LOWER) return 1; }                            /* lower */
  if (m & 0x40) { if (space && !cntrl && !(t & C1_DIGIT)) return 1; }      /* blank: no line breaks */
  if (m & 0x80) { if (t & C1_PUNCT) return 1; }                            /* punct */
  if (m & 0x200) { if (cntrl) return 1; }                                  /* cntrl */
  if (m & 0x400) { if (!cntrl && !space) return 1; }                       /* graph */
  if (m & 0x800) { if (!cntrl) return 1; }                                 /* print */
  if (m & 0x1000) { if (alpha || digit) return 1; }                        /* word */
  return 0;
}

/* Word constituent starting at s[0] (locale aware in UTF-8). */
static int word_char(SbRegex *r, const char *s) {
  unsigned char c = (unsigned char)s[0];
  if (c < 0x80 || !r->utf8) return sb_word_byte(c);
  int n = utf8_len(s);
  if (n == 4) return utf8_cp(s, 4) < 0x1F000;
  return wide_alpha_digit(s, n, C1_ALPHA | C1_DIGIT);
}

static int word_before(SbRegex *r, const char *s, size_t pos) {
  size_t i = pos - 1;
  for (size_t k = 0; r->utf8 && k < 3 && ((unsigned char)s[i] & 0xC0) == 0x80; k++) i--;
  return word_char(r, s + i);
}

/* Bytes consumed when `in` matches at s[0]; 0 when it does not. */
static int inst_len(SbRegex *r, Inst *in, const char *s) {
  unsigned char c = (unsigned char)s[0];
  if (in->op == I_CHAR) return (in->c == c || (r->icase && lowc(in->c) == lowc(c))) ? 1 : 0;
  if (in->op == I_ANY) return c && r->utf8 ? utf8_len(s) : c ? 1 : 0;
  if (in->op != I_CLASS) return 0;
  Class *cls = in->cls;
  int inset, len = 1;
  if (c < 0x80 || !r->utf8) {
    inset = has_bit(cls, c);
    if (!inset && r->icase) inset = has_bit(cls, lowc(c)) || has_bit(cls, upc(c));
  } else {
    len = utf8_len(s);
    inset = len == 1 && has_bit(cls, c);
    for (int k = 0; k < cls->nmb && !inset; k++) {
      size_t n = strlen(cls->mb[k]);
      if (strncmp(s, cls->mb[k], n) == 0) { inset = 1; len = (int)n; }
    }
    if (!inset && len > 1) inset = wide_in_class(cls, s, len);
  }
  return (cls->neg ? !inset : inset) ? len : 0;
}

/* Offsets are always relative to the original line, including on the next
 * match of grep -o and sed s///g. Never turn a suffix into a new ^ anchor. */
static int re_search(SbRegex *r, const char *s, size_t offset, int word, int full, int max, size_t *so, size_t *eo) {
  if (!r) return 0;
  if (r->prog->anchored && offset) return 0;
  Threads cur = {r->a, 0}, next = {r->b, 0};
  size_t first = 0, end = 0;
  int found = 0, base = 1;
  r->top = 1;
  r->limit = r->half;
  for (size_t pos = offset; ; pos++) {
    /* The start thread shares the epoch of the threads already in `cur`.
     * A match never begins inside a multi-byte character. */
    if (!found && (!r->prog->anchored || !pos) && !(r->utf8 && pos > offset && ((unsigned char)s[pos] & 0xC0) == 0x80) &&
        (!word || !pos || !word_before(r, s, pos)))
      add_thread(r, &cur, 0, 0, pos, s, pos);
    next_epoch(r);
    base = base == 1 ? r->half : 1;
    r->top = base;
    r->limit = base + r->half;
    for (int k = 0; k < cur.n; k++) {
      Thread t = cur.v[k];
      if (found && t.start > first) break;
      Inst *in = &r->prog->code[t.pc];
      if (t.cont) {
        /* Inside a multi-byte character or a backreference: consume only.
         * The thread waits at the next instruction, or at the reference (ref). */
        if (t.ref || ((unsigned char)s[pos] & 0xC0) == 0x80) {
          int ns = carry(r, t.slot);
          if (ns < 0) continue;
          if (t.cont > 1) push_thread(&next, r->tcap, t.pc, ns, (unsigned char)(t.cont - 1), t.ref, t.start);
          else add_thread(r, &next, t.ref ? t.pc + 1 : t.pc, ns, t.start, s, pos + 1);
        }
        continue;
      }
      if (in->op == I_MATCH) {
        if ((!full || !s[pos]) && (!word || !word_char(r, s + pos))) {
          if (!found || t.start < first) {
            if (!max && !so && !eo) return 1;
            found = 1;
            first = t.start;
            end = pos;
            memcpy(r->best, r->caps + (size_t)t.slot * r->cw, sizeof(size_t) * (size_t)r->cw);
          } else if (t.start == first && pos > end) {
            end = pos;
            memcpy(r->best, r->caps + (size_t)t.slot * r->cw, sizeof(size_t) * (size_t)r->cw);
          }
        }
        continue;
      }
      if (!s[pos]) continue;
      int len;
      if (in->op == I_BREF) {
        const size_t *cv = r->caps + (size_t)t.slot * r->cw;
        size_t bs = cv[2 * in->x], be = cv[2 * in->x + 1];
        size_t n = bs == (size_t)-1 ? 0 : be - bs;
        size_t k2 = 0;
        for (; k2 < n; k2++) {
          unsigned char a = (unsigned char)s[pos + k2], b = (unsigned char)s[bs + k2];
          if (a != b && !(r->icase && lowc(a) == lowc(b))) break;
        }
        if (k2 < n) continue;
        len = (int)n;
      } else {
        len = inst_len(r, in, s + pos);
        if (!len) continue;
      }
      /* Every thread that survives into `next` gets a capture vector in the
       * current pool region, so the other region can be reused next step. */
      int ns = carry(r, t.slot);
      if (ns < 0) continue;
      if (len > 1) push_thread(&next, r->tcap, in->op == I_BREF ? t.pc : t.pc + 1, ns, (unsigned char)(len - 1),
                                 (unsigned char)(in->op == I_BREF), t.start);
      else add_thread(r, &next, t.pc + 1, ns, t.start, s, pos + 1);
    }
    if (!s[pos] || (!next.n && (r->prog->anchored || found))) break;
    Threads swap = cur; cur = next; next = swap; next.n = 0;
  }
  if (!found) return 0;
  r->best[0] = first;
  r->best[1] = end;
  int count = r->prog->groups + 1;
  for (int g = 0; g < max && g < count; g++) {
    so[g] = r->best[2 * g];
    eo[g] = r->best[2 * g + 1];
  }
  return count;
}

int sb_regex_find(SbRegex *r, const char *s, size_t offset, int word, int full, size_t *so, size_t *eo) {
  return re_search(r, s, offset, word, full, (so || eo) ? 1 : 0, so, eo);
}

/* Fills so[0..max) / eo[0..max) with absolute offsets of the whole match
 * (index 0) and the capture groups; (size_t)-1 marks a group that did not
 * take part. Returns the number of groups plus one, 0 when nothing matched. */
int sb_regex_find_groups(SbRegex *r, const char *s, size_t offset, int max, size_t *so, size_t *eo) {
  return re_search(r, s, offset, 0, 0, max, so, eo);
}

int sb_match_ere_span(const char *pat, const char *s, int icase, size_t *so, size_t *eo) {
  return sb_regex_find(sb_regex_compile(pat, icase), s, 0, 0, 0, so, eo);
}

int sb_match_ere(const char *pat, const char *s, int icase) {
  return sb_match_ere_span(pat, s, icase, NULL, NULL);
}

/* ------------------------------------------------------------- glob support */

/* Bytes of the UTF-8 character at s[0] (the string is NUL terminated):
 * 1 for ASCII and for malformed lead bytes. */
int sb_utf8_char_len(const char *s) { return utf8_len(s); }

/* Does the character s[0..len) belong to the bracket class `name`?
 * -1 when the name is not a POSIX class. */
int sb_posix_class_match(const char *name, size_t n, const char *s, int len) {
  Class cls;
  memset(&cls, 0, sizeof(cls));
  if (!class_posix(&cls, name, n)) return -1;
  if (len <= 1) return has_bit(&cls, (unsigned char)s[0]);
  return wide_in_class(&cls, s, len);
}

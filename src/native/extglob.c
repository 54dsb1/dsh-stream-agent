/* Extended patterns compile to a small graph. A (state, byte position) pair
 * is visited once, so repetitions of nullable or overlapping alternatives
 * do not recurse forever. A negative group complements matching END positions,
 * not the whole subject: !(foo).txt must leave .txt for the following nodes. */
#include "sb.h"
#include <stdlib.h>
#include <string.h>

typedef struct State State;
struct State {
  char op;
  unsigned id;
  char *text;
  State *next, *other;
};

struct SbExt {
  State *start;
  unsigned count;
  int reverse;
};

typedef struct { State *first, *last; } Chain;
typedef struct { SbExt *prog; const char *p; int failed; } Compiler;

static State *state(Compiler *c, char op) {
  State *s=sb_alloc(sizeof(*s));
  s->op=op;
  s->id=c->prog->count++;
  return s;
}

static Chain chain(State *s) { return (Chain){s,s}; }

static Chain join(Chain a, Chain b) {
  if (!a.first) return b;
  if (!b.first) return a;
  a.last->next=b.first;
  return (Chain){a.first,b.last};
}

static const char *class_end(const char *p) {
  const char *q=p+1;
  if (*q=='!' || *q=='^') q++;
  if (*q==']') q++;
  while (*q) {
    if (*q==']') return q+1;
    if (*q=='\\' && q[1]) q++;
    else if (*q=='[' && q[1]==':') {
      const char *end=strstr(q+2,":]");
      if (end) q=end+1;
    }
    q++;
  }
  return p+1;
}

static Chain sequence(Compiler *c,int depth);

static Chain group(Compiler *c,char op,int depth) {
  State *end=state(c,'e'), *entry=NULL;
  for (;;) {
    Chain option=join(sequence(c,depth),chain(state(c,'e')));
    if (c->failed) return chain(end);
    option.last->next=end;
    if (!entry) entry=option.first;
    else {
      State *split=state(c,'|');
      split->next=entry;
      split->other=option.first;
      entry=split;
    }
    if (*c->p!='|') break;
    c->p++;
  }
  if (*c->p!=')') { c->failed=1; return chain(end); }
  c->p++;
  if (op=='!') {
    end->op='=';
    State *neg=state(c,'!');
    neg->other=entry;
    return chain(neg);
  }
  if (op=='+' || op=='*') { end->op='|'; end->other=entry; }
  if (op=='?' || op=='*') {
    State *skip=state(c,'|');
    skip->other=end;
    skip->next=entry;
    entry=skip;
  }
  return (Chain){entry,end};
}

static Chain sequence(Compiler *c,int depth) {
  Chain result={0};
  if (depth>64) c->failed=1;
  while (!c->failed && *c->p) {
    const char *p=c->p;
    if (depth && (*p=='|' || *p==')')) break;
    Chain piece;
    if (p[1]=='(' && strchr("@?+*!",*p)) {
      c->p+=2;
      piece=group(c,*p,depth+1);
    } else if (*p=='*' || *p=='?') {
      c->p++;
      piece=chain(state(c,*p));
    } else {
      const char *lit=p+(*p=='\\' && p[1]);
      c->p=*p=='[' ? class_end(p) : lit+sb_utf8_char_len(lit);
      State *word=state(c,*p=='[' && c->p>p+1 ? '[' : 'l');
      word->text=sb_strndup(lit,(size_t)(c->p-lit));
      piece=chain(word);
    }
    result=c->prog->reverse ? join(piece,result) : join(result,piece);
  }
  return result;
}

SbExt *sb_ext_compile(const char *pattern,int reverse) {
  const char *p=pattern;
  for (;*p;p++) {
    if (*p=='\\' && p[1]) { p++; continue; }
    if (p[1]=='(' && strchr("@?+*!",*p)) break;
  }
  if (!*p) return NULL;
  SbExt *prog=sb_alloc(sizeof(*prog));
  prog->reverse=reverse;
  Compiler c={prog,pattern,0};
  Chain body=sequence(&c,0);
  if (c.failed) return NULL;
  prog->start=join(body,chain(state(&c,'='))).first;
  return prog;
}

typedef struct {
  Shell *sh;
  const SbExt *prog;
  const char *s;
  size_t len, work, bytes;
  int ci, hidden, failed;
} Subject;

typedef struct { State *state; size_t at; } Task;
typedef struct {
  unsigned char *seen;
  Task *todo;
  size_t n,cap;
} Queue;

static void enqueue(Subject *s,Queue *q,State *pc,size_t at) {
  size_t bit=at*s->prog->count+pc->id;
  unsigned char mask=(unsigned char)(1u<<(bit&7));
  if (q->seen[bit>>3]&mask) return;
  q->seen[bit>>3]|=mask;
  if (q->n==q->cap) {
    size_t cap=q->cap ? q->cap*2 : 32;
    Task *p=realloc(q->todo,cap*sizeof(*p));
    if (!p) { s->failed=1; return; }
    q->todo=p;
    q->cap=cap;
  }
  q->todo[q->n++]=(Task){pc,at};
}

/* Offsets count bytes consumed from the selected end. */
static size_t step(Subject *s,size_t at,const char **ch) {
  if (s->prog->reverse) {
    const char *end=s->s+s->len-at;
    *ch=end-1;
    while (*ch>s->s && ((unsigned char)**ch&0xc0)==0x80) (*ch)--;
    return (size_t)(end-*ch);
  }
  *ch=s->s+at;
  size_t n=sb_utf8_char_len(*ch);
  return n<=s->len-at ? n : 1;
}

static ptrdiff_t run(Subject *s, State *entry,size_t from,int longest,unsigned char *ends) {
  size_t states=s->prog->count;
  if (s->len+1>SIZE_MAX/states) { s->failed=1; return -1; }
  size_t bytes=((s->len+1)*states+7)/8;
  if (bytes>64u*1024*1024-s->bytes) { s->failed=1; return -1; }
  Queue q={0};
  q.seen=calloc(bytes,1);
  if (!q.seen) { s->failed=1; return -1; }
  s->bytes+=bytes;
  ptrdiff_t best=-1;
  enqueue(s,&q,entry,from);
  while (q.n && !s->failed) {
    Task t=q.todo[--q.n];
    State *pc=t.state;
    size_t pos=t.at;
    if (!(++s->work&4095) && sb_expired(s->sh)) { s->failed=1; break; }
    if (pc->op=='=') {
      if (ends) ends[pos]=1;
      else if (best<0 || (longest ? pos>(size_t)best : pos<(size_t)best)) {
        best=(ptrdiff_t)pos;
        if (pos==(longest?s->len:from)) break;
      }
    } else if (pc->op=='e' || pc->op=='|') {
      enqueue(s,&q,pc->next,pos);
      if (pc->other) enqueue(s,&q,pc->other,pos);
    } else if (s->hidden && !pos && !(pc->op=='l' && pc->text[0]=='.')) {
      continue;
    } else if (pc->op=='!') {
      unsigned char *excluded=calloc(s->len+1,1);
      if (!excluded) { s->failed=1; break; }
      run(s,pc->other,pos,1,excluded);
      for (size_t i=pos;!s->failed;) {
        if (!excluded[i]) enqueue(s,&q,pc->next,i);
        if (i==s->len) break;
        const char *ch;
        i+=step(s,i,&ch);
      }
      free(excluded);
    } else {
      if (pc->op=='*') enqueue(s,&q,pc->next,pos);
      if (pos>=s->len) continue;
      const char *ch;
      size_t n=step(s,pos,&ch);
      if (pc->op=='*') enqueue(s,&q,pc,pos+n);
      else if (pc->op=='?' || sb_glob_atom(pc->text,ch,n,s->ci,pc->op=='['))
        enqueue(s,&q,pc->next,pos+n);
    }
  }
  free(q.seen);
  free(q.todo);
  s->bytes-=bytes;
  return best;
}

ptrdiff_t sb_ext_span(Shell *sh,const SbExt *prog,const char *str,size_t n,int longest,int ci,int hidden) {
  Subject sub={sh,prog,str,n,0,0,ci,hidden,0};
  ptrdiff_t result=run(&sub,prog->start,0,longest,NULL);
  if (sub.failed) {
    sh->timed_out=sb_expired(sh);
    sh->exit_requested=1;
    sh->exit_code=sh->timed_out?124:1;
    io_ewrites(&SB_IO_STD,"streambash: extended pattern exceeded available resources\n");
    return -1;
  }
  return result;
}

int sb_pattern_test(Shell *sh,const char *pat,const char *s,int extended) {
  int ci=!!(sh->flags & SB_NOCASEMATCH);
  SbExt *prog=extended ? sb_ext_compile(pat,0) : NULL;
  if (!prog) return sb_glob_match(pat,s,ci);
  size_t n=strlen(s);
  return sb_ext_span(sh,prog,s,n,1,ci,0)==(ptrdiff_t)n;
}

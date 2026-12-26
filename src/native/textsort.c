/* Text filters that reorder or reshape lines: sort, uniq, cut, tr. */
#include "tools.h"
#include <string.h>
#include <stdio.h>
#include <errno.h>
#include <stdlib.h>

enum { NUMERIC=1, FOLD=2, REVERSE=4, TRIM=8 };
typedef struct { unsigned first,last; int flags; } SortKey;
typedef struct { SortKey *keys; int n,flags,unique,stable; char delim; } SortSpec;
typedef struct { const SortSpec *spec; const char *line; const char **keys; size_t order; } Row;


/* sort -n uses decimal prefixes, not floating point: no precision loss for IDs. */
static int decimal_cmp(const char *x, const char *y) {
  x+=strspn(x," \t"); y+=strspn(y," \t");
  int nx=*x=='-', ny=*y=='-';
  if (nx) x++;
  if (ny) y++;
  x+=strspn(x,"0"); y+=strspn(y,"0");
  size_t a=strspn(x,"0123456789"), b=strspn(y,"0123456789");
  int c=a!=b ? (a>b?1:-1) : memcmp(x,y,a);
  x+=a; y+=b;
  x=*x=='.'?x+1:""; y=*y=='.'?y+1:"";
  if (nx!=ny) {
    if (!a && !b && !strspn(x+strspn(x,"0"),"123456789") &&
                    !strspn(y+strspn(y,"0"),"123456789")) return 0;
    return nx?-1:1;
  }
  while (!c) {
    int dx=*x>='0' && *x<='9', dy=*y>='0' && *y<='9';
    if (!dx && !dy) break;
    c=(dx?*x++:'0')-(dy?*y++:'0');
  }
  return nx?-c:c;
}

static int key_flag(char c) {
  return c=='n'?NUMERIC:c=='f'?FOLD:c=='r'?REVERSE:c=='b'?TRIM:0;
}

static int parse_key(const char *p,SortKey *k) {
  for (int end=0;end<2;end++) {
    if (*p<'1'||*p>'9') return 0;
    char *next;
    errno=0;
    unsigned long n=strtoul(p,&next,10);
    if (errno) return 0;
    if (end) k->last=n;
    else k->first=n;
    p=next;
    while (*p && key_flag(*p)) k->flags|=key_flag(*p++);
    if (!*p) return 1;
    if (*p++!=',') return 0;
  }
  return 0;
}

static const char *after_field(const char *p,char delim) {
  if (delim) return p+strcspn(p,(char[]){delim,0});
  p+=strspn(p," \t");
  return p+strcspn(p," \t");
}

/* Extract each key once, not once per comparison. In whitespace mode
 * leading blanks belong to the next field, unless -b was requested. */
static const char *extract_key(const char *line,SortKey key,char delim) {
  const char *p=line;
  unsigned col=1;
  while (*p && col<key.first) {
    p=after_field(p,delim);
    if (delim && *p) p++;
    col++;
  }
  if (key.flags&TRIM) p+=strspn(p," \t");
  if (!key.last || !*p) return p;
  if (key.last<key.first) return "";
  const char *end=p;
  while (*end) {
    end=after_field(end,delim);
    if (col++==key.last || !*end) break;
    if (delim) end++;
  }
  return *end?sb_strndup(p,end-p):p;
}

static int keycmp(const Row *a,const Row *b) {
  const SortSpec *s=a->spec;
  for (int k=0;k<s->n;k++) {
    const char *x=a->keys[k], *y=b->keys[k];
    int flags=s->keys[k].flags;
    int c=flags&NUMERIC ? decimal_cmp(x,y) : flags&FOLD ? _stricmp(x,y) : strcmp(x,y);
    if (c) return flags&REVERSE ? -c : c;
  }
  return 0;
}

static int sort_cmp(const void *x,const void *y) {
  const Row *a=x,*b=y;
  int c=keycmp(a,b);
  if (c) return c;
  if (a->spec->stable || a->spec->unique) return (a->order>b->order)-(a->order<b->order);
  c=strcmp(a->line,b->line);
  return a->spec->flags&REVERSE ? -c:c;
}

int u_sort(Shell *sh,char **argv,int argc,IO *io) {
  SortSpec spec={.keys=sb_alloc(sizeof(SortKey)*(size_t)argc)};
  int i=1;
  for (;i<argc && argv[i][0]=='-' && argv[i][1];i++) {
    if (!strcmp(argv[i],"--")) { i++; break; }
    for (const char *p=argv[i]+1; *p; p++) {
      if (*p=='s') spec.stable=1;
      else if (*p=='u') spec.unique=1;
      else if (key_flag(*p)) spec.flags|=key_flag(*p);
      else if (*p=='t' || *p=='k') {
        const char *v=p[1]?p+1:++i<argc?argv[i]:NULL;
        if (!v || !*v) goto invalid;
        if (*p=='t') {
          if (v[1]) goto invalid;
          spec.delim=*v;
        } else if (!parse_key(v,&spec.keys[spec.n++])) goto invalid;
        break;
      } else goto invalid;
    }
  }
  if (!spec.n) spec.keys[spec.n++]=(SortKey){.first=1};
  for (int k=0;k<spec.n;k++) if (!spec.keys[k].flags) spec.keys[k].flags=spec.flags;
  Row *rows=NULL;
  size_t count=0,capacity=0;
  Sbuf line={0},out={0};
  int rc=0;
  do {
    const char *path=i<argc?argv[i]:"-";
    LR r;
    if (!lr_open(&r,path,io)) { need_file(io,"sort",path); rc=2; break; }
    while (lr_line(&r,&line)) {
      if ((count&1023)==0 && sb_expired(sh)) { rc=124; break; }
      if (count==capacity) {
        capacity=capacity?capacity*2:128;
        Row *next=realloc(rows,sizeof(*rows)*capacity);
        if (!next) { rc=2; break; }
        rows=next;
      }
      Row *row=&rows[count];
      row->line=sb_strdup(line.p?line.p:"");
      row->spec=&spec;
      row->order=count++;
      row->keys=sb_alloc(sizeof(*row->keys)*spec.n);
      for (int k=0;k<spec.n;k++) row->keys[k]=extract_key(row->line,spec.keys[k],spec.delim);
    }
    lr_close(&r);
    if (r.error) rc=2;
  } while (!rc && ++i<argc);
  free(line.p);
  if (!rc && count>1) qsort(rows,count,sizeof(*rows),sort_cmp);
  for (size_t k=0;!rc && k<count;k++) {
    if (spec.unique && k && !keycmp(&rows[k-1],&rows[k])) continue;
    sbuf_adds(&out,rows[k].line);
    end_line(io,&out);
  }
  flush_lines(io,&out);
  free(rows);free(out.p);
  return rc;
invalid:
  io_ewrites(io,"sort: unsupported option or invalid key\n");
  return 2;
}

static const char *uniq_field(const char *p,unsigned fields,unsigned skip) {
  while (fields-- && *p) p=after_field(p,0);
  size_t n=strlen(p);
  return p+(skip<n?skip:n);
}

int u_uniq(Shell *sh, char **argv, int argc, IO *io) {
  (void)sh;
  int count=0, dup=0, unique=0, fold=0, i=1;
  unsigned fields=0,skip=0,width=~0u;
  for (;i<argc && argv[i][0]=='-' && argv[i][1];i++) {
    if (!strcmp(argv[i],"--")) { i++; break; }
    for (const char *p=argv[i]+1;*p;p++) {
      if (*p=='c') count=1;
      else if (*p=='d') dup=1;
      else if (*p=='u') unique=1;
      else if (*p=='i') fold=1;
      else if (strchr("fsw",*p)) {
        const char *v=p[1]?p+1:++i<argc?argv[i]:NULL;
        if (!v || !*v || strspn(v,"0123456789")!=strlen(v)) return 1;
        unsigned n=strtoul(v,NULL,10);
        if (*p=='f') fields=n;
        if (*p=='s') skip=n;
        if (*p=='w') width=n;
        break;
      }
      else { io_eprintf(io,"uniq: unsupported option: -%c\n",*p); return 1; }
    }
  }
  if (argc-i>1) { io_ewrites(io,"uniq: use redirection for output\n"); return 1; }
  LR r;
  const char *path=i<argc?argv[i]:"-";
  if (!lr_open(&r,path,io)) return need_file(io,"uniq",path);
  Sbuf line={0},prev={0},out={0};
  unsigned long long n=0;
  for (;;) {
    int more=lr_line(&r,&line);
    if (more && n) {
      const char *a=uniq_field(prev.p?prev.p:"",fields,skip),*b=uniq_field(line.p?line.p:"",fields,skip);
      size_t na=prev.len-(prev.p?(size_t)(a-prev.p):0);
      size_t nb=line.len-(line.p?(size_t)(b-line.p):0);
      if (na>width) na=width;
      if (nb>width) nb=width;
      if (na==nb && (!na || !(fold?_memicmp(a,b,na):memcmp(a,b,na)))) { n++; continue; }
    }
    if (n && (!dup || n>1) && (!unique || n==1)) {
      if (count) sbuf_addf(&out,"%7llu ",n);
      sbuf_add(&out,prev.p,prev.len);
      end_line(io,&out);
    }
    if (!more) break;
    Sbuf swap=prev;prev=line;line=swap;
    n=1;
  }
  flush_lines(io,&out);
  free(out.p);free(prev.p);free(line.p);
  lr_close(&r);
  return r.error?1:0;
}

typedef struct { size_t lo,hi; } FieldRange;
static int range_cmp(const void *a,const void *b) {
  size_t x=((const FieldRange*)a)->lo,y=((const FieldRange*)b)->lo;
  return (x>y)-(x<y);
}

/* Parse once per command, merge overlapping ranges, then walk each row once. */
static int cut_ranges(const char *s, FieldRange *ranges) {
  int n=0;
  for (;;) {
    size_t lo=1, hi;
    char *end;
    errno=0;
    if (*s!='-') {
      if (*s<'0' || *s>'9') return 0;
      lo=strtoull(s,&end,10); s=end;
      if (!lo || errno) return 0;
      hi=lo;
    } else if (s[1]<'0' || s[1]>'9') return 0;
    if (*s=='-') {
      s++; hi=(size_t)-1;
      if (*s>='0' && *s<='9') { hi=strtoull(s,&end,10); s=end; }
      if (errno || hi<lo) return 0;
    }
    ranges[n++]=(FieldRange){lo,hi};
    if (!*s) break;
    if (*s++!=',') return 0;
  }
  qsort(ranges,n,sizeof(*ranges),range_cmp);
  int k=0;
  for (int j=1;j<n;j++) {
    if (ranges[j].lo>ranges[k].hi) ranges[++k]=ranges[j];
    else if (ranges[j].hi>ranges[k].hi) ranges[k].hi=ranges[j].hi;
  }
  return k+1;
}

int u_cut(Shell *sh,char **argv,int argc,IO *io) {
  const char *fields=NULL,*separator=NULL;
  char delim='\t';
  int i=1, skip=0,rc=0,complement=0,bytes=0,has_delim=0;
  for (;i<argc && argv[i][0]=='-' && argv[i][1];i++) {
    if (!strcmp(argv[i],"--")) { i++; break; }
    if (!strcmp(argv[i],"--complement")) { complement=1; continue; }
    if (!strncmp(argv[i],"--output-delimiter=",19)) { separator=argv[i]+19; continue; }
    if (!strcmp(argv[i],"--output-delimiter")) {
      if (++i==argc) goto invalid;
      separator=argv[i]; continue;
    }
    const char *p=argv[i]+1;
    while (*p=='s') { skip=1; p++; }
    if (!*p) continue;
    char flag=*p++;
    if (!strchr("dfbc",flag)) goto invalid;
    if (!*p) { if (++i==argc) goto invalid; p=argv[i]; }
    if (flag=='d') { if (*p && p[1]) goto invalid; delim=*p; has_delim=1; }
    else { if (fields) goto invalid; fields=p; bytes=flag!='f'; }
  }
  if (!fields || (bytes && (has_delim || skip))) goto invalid;
  size_t capacity=1;
  for (const char *p=fields;*p;p++) capacity+=*p==',';
  FieldRange *ranges=sb_alloc(sizeof(*ranges)*capacity);
  int n=cut_ranges(fields,ranges);
  if (!n) goto invalid;
  size_t sep_len=separator?strlen(separator):0;
  if (separator && !sep_len) sep_len=1;
  Sbuf line={0},out={0};
  do {
    LR r;
    const char *path=i<argc?argv[i]:"-";
    if (!lr_open(&r,path,io)) { rc=need_file(io,"cut",path); continue; }
    while (lr_line(&r,&line)) {
      if (sb_expired(sh)) { rc=124; break; }
      const char *p=line.p?line.p:"",*end=p+line.len;
      int emitted=0,k=0;
      if (bytes) {
        size_t pos=0;
        for (int j=0;j<=n && pos<line.len;j++) {
          size_t lo=j==n || ranges[j].lo>line.len?line.len:ranges[j].lo-1;
          size_t hi=j==n || ranges[j].hi>line.len?line.len:ranges[j].hi;
          size_t a=complement?pos:lo,b=complement?lo:hi;
          if (a<b) {
            if (emitted && separator) sbuf_add(&out,separator,sep_len);
            sbuf_add(&out,p+a,b-a); emitted=1;
          }
          pos=hi;
        }
      } else {
        const char *q=memchr(p,delim,line.len);
        if (!q) {
          if (skip) continue;
          sbuf_add(&out,p,line.len);
        } else for (size_t field=1;;field++) {
          int hit=k<n && field>=ranges[k].lo;
          if (hit!=complement) {
            if (emitted) {
              if (separator) sbuf_add(&out,separator,sep_len);
              else sbuf_addc(&out,delim);
            }
            sbuf_add(&out,p,(size_t)((q?q:end)-p)); emitted=1;
          }
          if (!q) break;
          if (k<n && field==ranges[k].hi && ++k==n && !complement) break;
          p=q+1;
          q=memchr(p,delim,(size_t)(end-p));
        }
      }
      end_line(io,&out);
    }
    if (r.error) rc=1;
    lr_close(&r);
  } while (rc!=124 && ++i<argc);
  flush_lines(io,&out);
  free(line.p);free(out.p);
  return rc;
invalid:
  io_ewrites(io,"cut: invalid delimiter, option or field list\n");
  return 1;
}

static unsigned char tr_char(const char **pp) {
  const char *p = *pp;
  if (*p != '\\' || p[1] == 0) { *pp = p + 1; return (unsigned char)*p; }
  if (p[1]>='0' && p[1]<='7') {
    unsigned code=0;
    p++;
    for (int k=0;k<3 && *p>='0' && *p<='7' && code*8+(*p-'0')<=255;k++)
      code=code*8+(*p++-'0');
    *pp=p;
    return (unsigned char)code;
  }
  char e = p[1];
  *pp = p + 2;
  switch (e) {
    case 'n': return '\n';
    case 't': return '\t';
    case 'r': return '\r';
    case 'a': return '\a';
    case 'b': return '\b';
    case 'f': return '\f';
    case 'v': return '\v';
    case '\\': return '\\';
    default: return (unsigned char)e;
  }
}

static int expand_set(const char *p,unsigned char *out,int cap) {
  int n=0;
  while (*p) {
    if (p[0]=='[' && p[1]==':') {
      const char *end=strstr(p+2,":]");
      if (!end || end-p>10) return -1;
      char *cls=sb_strndup(p+2,end-p-2);
      for (int v=0;v<128;v++) {
        int upper=v>='A'&&v<='Z',lower=v>='a'&&v<='z',digit=v>='0'&&v<='9';
        int alnum=upper||lower||digit, match=0;
        if (!strcmp(cls,"upper")) match=upper;
        else if (!strcmp(cls,"lower")) match=lower;
        else if (!strcmp(cls,"digit")) match=digit;
        else if (!strcmp(cls,"alnum")) match=alnum;
        else if (!strcmp(cls,"alpha")) match=upper||lower;
        else if (!strcmp(cls,"blank")) match=v==32||v==9;
        else if (!strcmp(cls,"space")) match=v==32||(v>=9 && v<=13);
        else if (!strcmp(cls,"cntrl")) match=v<32 || v==127;
        else if (!strcmp(cls,"graph")) match=v>32 && v<127;
        else if (!strcmp(cls,"print")) match=v>=32 && v<127;
        else if (!strcmp(cls,"punct")) match=v>32 && v<127 && !alnum;
        else if (!strcmp(cls,"xdigit")) match=digit || ((v|32)>='a' && (v|32)<='f');
        else return -1;
        if (match) { if (n==cap) return -1; out[n++]=(unsigned char)v; }
      }
      p=end+2;
      continue;
    }
    unsigned a=tr_char(&p),z=a;
    if (*p=='-' && p[1]) { p++; z=tr_char(&p); }
    if (z<a || z-a+1>(unsigned)(cap-n)) return -1;
    for (unsigned v=a;v<=z;v++) out[n++]=(unsigned char)v;
  }
  return n;
}

int u_tr(Shell *sh,char **argv,int argc,IO *io) {
  int del=0,squeeze=0,comp=0,truncate=0,i=1;
  for (;i<argc && argv[i][0]=='-' && argv[i][1];i++) {
    if (!strcmp(argv[i],"--")) { i++; break; }
    for (const char *p=argv[i]+1;*p;p++) {
      if (*p=='d') del=1;
      else if (*p=='s') squeeze=1;
      else if (*p=='c' || *p=='C') comp=1;
      else if (*p=='t') truncate=1;
      else goto invalid;
    }
  }
  int sets=argc-i;
  if (sets!= (del ? 1+squeeze : 2) && !(squeeze && !del && sets==1)) goto invalid;
  unsigned char first[1024],second[1024],in[256]={0},squash[256]={0},map[256];
  int a=expand_set(argv[i],first,sizeof(first));
  int b=sets==2?expand_set(argv[i+1],second,sizeof(second)):0;
  if (a<0 || b<0 || (!del && sets==2 && !b && !truncate)) goto invalid;
  for (int j=0;j<a;j++) in[first[j]]=1;
  if (comp) {
    a=0;
    for (int v=0;v<256;v++) if (!in[v]) first[a++]=(unsigned char)v;
  }
  for (int v=0;v<256;v++) map[v]=(unsigned char)v;
  if (!del && b) for (int j=0;j<a && (!truncate || j<b);j++) map[first[j]]=second[j<b?j:b-1];
  if (squeeze) {
    if (sets==2) for (int j=0;j<b;j++) squash[second[j]]=1;
    else for (int j=0;j<a;j++) squash[first[j]]=1;
  }
  HANDLE h=io->in?io->in:GetStdHandle(STD_INPUT_HANDLE);
  char data[32768];
  int last=-1;
  for (;;) {
    DWORD got=0,n=0;
    if (sb_expired(sh)) return 124;
    if (!read_chunk(h,data,sizeof(data),&got)) return 1;
    if (!got) return 0;
    for (DWORD k=0;k<got;k++) {
      unsigned char c=(unsigned char)data[k];
      if (del && in[c]!=comp) continue;
      c=map[c];
      if (last==c && squash[c]) continue;
      last=c;
      data[n++]=(char)c;
    }
    if (n) io_write(io,data,n);
  }
invalid:
  io_ewrites(io,"tr: invalid option, character set or operands\n");
  return 1;
}

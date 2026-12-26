/* Build argv directly. No reparsing of filenames by a shell. */
#include "tools.h"
#include <stdlib.h>
#include <string.h>

typedef struct {
  Shell *sh;
  IO child;
  char **base, **args;
  int fixed, count, per, status, ran;
  size_t bytes, overhead;
  const char *repl;
} Batch;

size_t tool_arg_cost(const char *v) {
  size_t size=3;
  for (;*v;v++) size+=(*v=='"' || *v=='\\') ? 2 : 1;
  return size;
}

char *tool_replace(const char *src,const char *token,const char *value) {
  Sbuf arg={0};
  size_t len=strlen(token);
  const char *match;
  while ((match=strstr(src,token))) {
    sbuf_add(&arg,src,match-src);
    sbuf_adds(&arg,value);
    src=match+len;
  }
  sbuf_adds(&arg,src);
  if (!arg.p) sbuf_addc(&arg,0);
  return arg.p;
}

int tool_invoke(Shell *sh,IO *io,const char *tool,char **args,int n,int *code) {
  if (sb_expired(sh)) return 124;
  args[n]=NULL;
  const char *name=args[0];
  /* Common filters work without Git. Do not invoke stateful shell builtins. */
  if (!strcmp(name,"echo") || !strcmp(name,"true") || !strcmp(name,"false") ||
      (!strcmp(name,"printf") && (n<2 || strcmp(args[1],"-v"))) ||
      !strcmp(name,"cat") || !strcmp(name,"wc") || !strcmp(name,"grep") ||
      !strcmp(name,"basename") || !strcmp(name,"dirname")) {
    *code=sb_builtin_run(sh,name,args,n,io);
    return 0;
  }
  DWORD pid;
  char *exe=sb_resolve_command(sh,name);
  if (!exe) { io_eprintf(io,"%s: %s: command not found\n",tool,name); return 127; }
  if (sb_spawn_resolved(sh,args,n,io,NULL,&pid,exe)) return 126;
  return sb_wait(sh,pid,code) ? 124 : 0;
}

static int run_batch(Batch *b) {
  b->ran=1;
  int code=0;
  int rc=tool_invoke(b->sh,&b->child,"xargs",b->args,b->fixed+b->count,&code);
  if (rc) return rc;
  if (code==255) return 124;
  if (code!=0) b->status=123;
  return 0;
}

static int flush(Batch *b) {
  int rc=run_batch(b);
  for (int i=0;i<b->count;i++) free(b->args[b->fixed+i]);
  b->count=0;
  b->bytes=b->overhead;
  return rc;
}

static int replace(Batch *b,const char *item) {
  for (int i=1;i<b->fixed;i++) b->args[i]=tool_replace(b->base[i],b->repl,item);
  int rc=run_batch(b);
  for (int i=1;i<b->fixed;i++) free(b->args[i]);
  return rc;
}

static int submit(Batch *b,Sbuf *word) {
  if (b->repl) {
    int rc=replace(b,word->len ? word->p : "");
    word->len=0;
    return rc;
  }
  /* Leave room for Windows command line quoting. Dispatch as many batches
   * as needed rather than silently dropping all arguments after a fixed cap. */
  size_t cost=word->len?tool_arg_cost(word->p):3;
  if (b->count && (b->count>=b->per || b->bytes+cost>TOOL_ARG_BYTES)) {
    int rc=flush(b);
    if (rc) return rc;
  }
  if (!word->len) sbuf_addc(word,0);
  b->args[b->fixed+b->count++]=word->p;
  b->bytes+=cost;
  *word=(Sbuf){0};
  return 0;
}

static int delimiter(const char *v) {
  if (*v && !v[1]) return (unsigned char)*v;
  if (*v!='\\' || !v[1]) return -1;
  const char *esc="abfnrtv\\";
  const char *m=strchr(esc,v[1]);
  if (m && !v[2]) return "\a\b\f\n\r\t\v\\"[m-esc];
  char *end;
  int hex=v[1]=='x';
  const char *s=v+1+hex;
  long n=strtol(s,&end,hex?16:8);
  return *s && !*end && n>=0 && n<=255 ? (int)n : -1;
}

int u_xargs(Shell *sh,char **argv,int argc,IO *io) {
  int i=1,delim=-1,empty=1;
  Batch b={.sh=sh,.child=*io,.per=TOOL_ARG_BYTES/3};
  for (;i<argc && argv[i][0]=='-' && argv[i][1];i++) {
    const char *a=argv[i];
    if (!strcmp(a,"--")) { i++; break; }
    if (!strcmp(a,"--null")) { delim=0; continue; }
    if (!strcmp(a,"--no-run-if-empty")) { empty=0; continue; }
    for (const char *p=a+1;*p;p++) {
      if (*p=='0') { delim=0; continue; }
      if (*p=='r') { empty=0; continue; }
      if (!strchr("ndI",*p)) goto invalid;
      const char *v=p[1]?p+1:(++i<argc?argv[i]:NULL);
      if (!v || !*v) goto invalid;
      if (*p=='I') { b.repl=v; empty=0; }
      else if (*p=='d') { if ((delim=delimiter(v))<0) goto invalid; }
      else {
        long n=strtol(v,NULL,10);
        if (n<1 || strspn(v,"0123456789")!=strlen(v)) goto invalid;
        b.per=n<TOOL_ARG_BYTES/3?(int)n:TOOL_ARG_BYTES/3;
      }
      break;
    }
  }
  char *fallback[]={"echo",NULL};
  b.base=i<argc?argv+i:fallback;
  b.fixed=i<argc?argc-i:1;
  b.args=sb_alloc(sizeof(char *)*(b.fixed+b.per+1));
  for (int k=0;k<b.fixed;k++) {
    b.args[k]=b.base[k];
    b.overhead+=tool_arg_cost(b.base[k]);
  }
  b.bytes=b.overhead;
  b.child.in=CreateFileW(L"NUL",GENERIC_READ,FILE_SHARE_READ|FILE_SHARE_WRITE,
                          NULL,OPEN_EXISTING,FILE_ATTRIBUTE_NORMAL,NULL);
  if (b.child.in==INVALID_HANDLE_VALUE) return 1;
  HANDLE input=io->in?io->in:GetStdHandle(STD_INPUT_HANDLE);
  Sbuf word={0};
  char data[16384];
  int rc=0,quote=0,escape=0,started=0;
  while (!rc) {
    DWORD len=0;
    if (!read_chunk(input,data,sizeof(data),&len)) { rc=1; break; }
    if (!len) break;
    for (DWORD k=0;k<len && !rc;k++) {
      unsigned char c=(unsigned char)data[k];
      if (delim>=0) {
        if (c==delim) { rc=submit(&b,&word); started=0; continue; }
      } else if (escape) escape=0;
      else if (quote) {
        if (c==quote) { quote=0; continue; }
      } else if (c=='\\') { escape=1; continue; }
      else if (c=='\'' || c=='"') { quote=c; started=1; continue; }
      else if (c=='\n' || ((c==' ' || c=='\t' || c=='\r') && (!b.repl || !started))) {
        if (started) rc=submit(&b,&word);
        started=0;
        continue;
      }
      if (!c) { io_ewrites(io,"xargs: unexpected NUL, use -0\n"); rc=1; break; }
      sbuf_addc(&word,(char)c);
      started=1;
    }
    if (sb_expired(sh)) rc=124;
  }
  if (!rc && (quote || escape)) { io_ewrites(io,"xargs: incomplete quoted argument\n"); rc=1; }
  if (!rc && started) rc=submit(&b,&word);
  if (!rc && (b.count || (!b.ran && empty))) rc=flush(&b);
  for (int k=0;k<b.count;k++) free(b.args[b.fixed+k]);
  free(word.p);
  CloseHandle(b.child.in);
  return rc ? rc : b.status;
invalid:
  io_ewrites(io,"xargs: invalid or unsupported option\n");
  return 1;
}

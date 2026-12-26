/* Byte streams must not use line readers: both NUL and CRLF are data. */
#include "tools.h"
#include <stdlib.h>
#include <string.h>
#include <errno.h>

static int number(const char *s, unsigned long *out) {
  if (!s || !*s || strspn(s,"0123456789")!=strlen(s)) return 0;
  errno=0;
  *out=strtoul(s,NULL,10);
  return errno==0;
}

static const char alphabet[]="ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

int u_base64(Shell *sh,char **argv,int argc,IO *io) {
  int decode=0,ignore=0,i=1;
  unsigned long wrap=76;
  for (;i<argc && argv[i][0]=='-' && argv[i][1];i++) {
    const char *p=argv[i];
    if (!strcmp(p,"--")) { i++; break; }
    if (!strcmp(p,"--decode")) { decode=1; continue; }
    if (!strcmp(p,"--ignore-garbage")) { ignore=1; continue; }
    if (!strncmp(p,"--wrap=",7)) { if (!number(p+7,&wrap)) goto invalid; continue; }
    for (p++;*p;p++) {
      if (*p=='d') decode=1;
      else if (*p=='i') ignore=1;
      else if (*p=='w') {
        if (!number(p[1]?p+1:++i<argc?argv[i]:NULL,&wrap)) goto invalid;
        break;
      } else goto invalid;
    }
  }
  if (argc-i>1) goto invalid;
  const char *path=i<argc?argv[i]:"-";
  LR r;
  if (!lr_open(&r,path,io)) return need_file(io,"base64",path);
  unsigned char index[256];
  memset(index,255,sizeof(index));
  for (int j=0;j<64;j++) index[(unsigned char)alphabet[j]]=(unsigned char)j;
  unsigned acc=0,bits=0;
  int rc=0,pad=0;
  unsigned long col=0;
  Sbuf out={0};
  for (;;) {
    DWORD got=0;
    if (sb_expired(sh)) { rc=124; break; }
    if (!read_chunk(r.h,r.buf,sizeof(r.buf),&got)) { rc=1; break; }
    if (!got) break;
    for (DWORD k=0;k<got;k++) {
      unsigned char c=(unsigned char)r.buf[k];
      if (decode) {
        if (c=='\n' || (ignore && c!='=' && index[c]==255)) continue;
        if (c=='=') {
          if (bits==4 && !pad) { pad=1; continue; }
          if ((bits==4 && pad) || (bits==2 && !pad)) { bits=acc=pad=0; continue; }
          rc=1; break;
        }
        if (pad || index[c]==255) { rc=1; break; }
        acc=(acc<<6)|index[c]; bits+=6;
        if (bits>=8) { bits-=8; sbuf_addc(&out,(char)(acc>>bits)); }
      } else {
        acc=(acc<<8)|c; bits+=8;
        while (bits>=6) {
          bits-=6;
          sbuf_addc(&out,alphabet[(acc>>bits)&63]);
          if (wrap && ++col==wrap) { sbuf_addc(&out,'\n'); col=0; }
        }
      }
    }
    flush_lines(io,&out);
    if (rc) break;
  }
  if (decode && bits && !rc) rc=1;
  if (!decode && !rc) {
    if (bits) {
      char tail[3]={alphabet[(acc<<(6-bits))&63],'=','='};
      for (unsigned k=0;k<(bits==2?3u:2u);k++) {
        sbuf_addc(&out,tail[k]);
        if (wrap && ++col==wrap) { sbuf_addc(&out,'\n'); col=0; }
      }
    }
    if (col) sbuf_addc(&out,'\n');
  }
  if (rc==1) io_ewrites(io,"base64: invalid input or read error\n");
  flush_lines(io,&out); free(out.p); lr_close(&r);
  return rc;
invalid:
  io_ewrites(io,"base64: invalid option or extra operand\n");
  return 1;
}

static void address(Sbuf *out,char mode,unsigned long long n) {
  if (mode=='n') return;
  sbuf_addf(out,mode=='x'?"%06llx":mode=='d'?"%07llu":"%07llo",n);
}

static void dump_byte(Sbuf *out,unsigned char c) {
  const char *esc="\0------abtnvfr";
  if (!c) sbuf_adds(out,"  \\0");
  else if (c>=7 && c<=13) sbuf_addf(out,"  \\%c",esc[c]);
  else if (c>=32 && c<127) sbuf_addf(out,"   %c",c);
  else sbuf_addf(out," %03o",(unsigned)c);
}

int u_od(Shell *sh,char **argv,int argc,IO *io) {
  char addr='o',fmt='o';
  unsigned unit=2;
  unsigned long width=16,skip=0,limit=0;
  int i=1,verbose=0,bounded=0;
  for (;i<argc && argv[i][0]=='-' && argv[i][1];i++) {
    if (!strcmp(argv[i],"--")) { i++; break; }
    for (const char *p=argv[i]+1;*p;p++) {
      if (*p=='v') { verbose=1; continue; }
      if (*p=='b'||*p=='c'||*p=='x') {
        fmt=*p=='b'?'o':*p; unit=*p=='x'?2:1;
        continue;
      }
      if (!strchr("AtjNw",*p)) goto invalid;
      const char *arg=p[1]?p+1:(++i<argc?argv[i]:NULL);
      if (!arg || !*arg) goto invalid;
      if (*p=='A') {
        if (arg[1] || !strchr("nodx",*arg)) goto invalid;
        addr=*arg;
      } else if (*p=='t') {
        fmt=*arg;
        if (fmt=='c' && !arg[1]) unit=1;
        else if (strchr("xou",fmt) && arg[1] && !arg[2] && strchr("124",arg[1])) unit=arg[1]-'0';
        else goto invalid;
      } else if (*p=='N') {
        if (!number(arg,&limit)) goto invalid;
        bounded=1;
      } else if (!number(arg,*p=='j'?&skip:&width)) goto invalid;
      break;
    }
  }
  if (!width || width>65536 || width%unit || argc-i>1) goto invalid;
  const char *path=i<argc?argv[i]:"-";
  LR r;
  if (!lr_open(&r,path,io)) return need_file(io,"od",path);
  unsigned char *line=sb_alloc(width),*prev=sb_alloc(width);
  int saved=0,repeated=0,rc=0,eof=0;
  unsigned long long offset=skip;
  Sbuf out={0};
  while (!eof && (!bounded || limit)) {
    if (sb_expired(sh)) { rc=124; break; }
    DWORD n=0, want=bounded && limit<width ? limit:width;
    while (n<want) {
      if (r.pos==r.len) {
        DWORD got=0, cap=sizeof(r.buf);
        if (bounded && skip<cap && limit-n<cap-skip) cap=skip+limit-n;
        if (!read_chunk(r.h,r.buf,cap,&got)) rc=1;
        r.pos=0; r.len=got;
        if (!got) { eof=1; break; }
      }
      DWORD take=(DWORD)(r.len-r.pos);
      if (skip) {
        if (take>skip) take=skip;
        skip-=take;
      } else {
        if (take>want-n) take=want-n;
        memcpy(line+n,r.buf+r.pos,take); n+=take;
      }
      r.pos+=take;
    }
    if (!n) break;
    if (!verbose && saved && n==width && !memcmp(line,prev,n)) {
      if (!repeated) sbuf_adds(&out,"*\n");
      repeated=1;
    } else {
      address(&out,addr,offset);
      for (DWORD j=0;j<n;j+=unit) {
        unsigned v=0;
        memcpy(&v,line+j,n-j<unit?n-j:unit);
        if (fmt=='c') dump_byte(&out,(unsigned char)v);
        else if (fmt=='x') sbuf_addf(&out," %0*x",unit*2,v);
        else if (fmt=='o') sbuf_addf(&out," %0*o",(unit*8+2)/3,v);
        else sbuf_addf(&out," %*u",unit==1?3:unit==2?5:10,v);
      }
      end_line(io,&out);
      if (!verbose && n==width) { memcpy(prev,line,n); saved=1; }
      repeated=0;
    }
    offset+=n;
    if (bounded) limit-=n;
  }
  if (skip && !rc) { io_ewrites(io,"od: cannot skip past end of input\n"); rc=1; }
  if (!rc && addr!='n') { address(&out,addr,offset); end_line(io,&out); }
  flush_lines(io,&out); free(out.p); lr_close(&r);
  return rc;
invalid:
  io_ewrites(io,"od: unsupported format, width or operand\n");
  return 1;
}

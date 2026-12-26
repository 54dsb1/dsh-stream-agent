#include "sb.h"
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

/* Use the same switches for "set -eu", "set -o ..." and shopt -o. */
/* `invert`: the flag is stored cleared while the option is on (braceexpand). */
typedef struct { const char *name; char short_name; unsigned flag; int invert; } Option;
static const Option standard[]={
  {"errexit",'e',0,0}, {"errtrace",'E',SB_ERRTRACE,0}, {"nounset",'u',0,0}, {"pipefail",0,0,0}, {"xtrace",'x',0,0},
  {"noglob",'f',SB_NOGLOB,0}, {"noclobber",'C',SB_NOCLOBBER,0},
  {"",'B',SB_NOBRACE,1}, {0}
};
static const Option extended[]={
  {"extglob",0,SB_EXTGLOB,0}, {"nocasematch",0,SB_NOCASEMATCH,0},
  {"dotglob",0,SB_DOTGLOB,0}, {"nullglob",0,SB_NULLGLOB,0}, {"failglob",0,SB_FAILGLOB,0},
  {"nocaseglob",0,SB_NOCASEGLOB,0}, {"globstar",0,SB_GLOBSTAR,0},
  {"braceexpand",0,SB_NOBRACE,1}, {0}
};

static int option(Shell *sh,const Option *o,int set) {
  if (o->flag) {
    if (set>=0) {
      if (set ^ o->invert) sh->flags|=o->flag;
      else sh->flags&=~o->flag;
    }
    return o->invert ? !(sh->flags&o->flag) : !!(sh->flags&o->flag);
  }
  int *field=o->short_name=='e' ? &sh->opt_e : o->short_name=='u' ? &sh->opt_u :
             o->short_name=='x' ? &sh->opt_x : &sh->opt_pipefail;
  if (set>=0) *field=set;
  return *field;
}

int sb_option(Shell *sh,const char *name,char key,int on,IO *io) {
  for (const Option *o=standard;o->name;o++) {
    if (key ? o->short_name==key : !strcmp(name,o->name)) {
      option(sh,o,on);
      return 0;
    }
  }
  if (key) io_eprintf(io,"set: unknown option -%c\n",key);
  else io_eprintf(io,"set: %s: invalid option name\n",name);
  return 2;
}

int bi_set(Shell *sh,char **argv,int argc,IO *io) {
  int i=1,clear=0;
  while (i<argc) {
    const char *a=argv[i];
    if (!strcmp(a,"--")) { i++; clear=1; break; }
    if (!strcmp(a,"-")) { i++; sh->opt_x=0; break; }
    if ((*a!='-' && *a!='+') || !a[1]) break;
    int on=*a=='-';
    i++;
    for (const char *p=a+1;*p;p++) {
      if (*p!='o') {
        if (sb_option(sh,NULL,*p,on,io)) return 2;
      } else if (i<argc) {
        if (sb_option(sh,argv[i++],0,on,io)) return 2;
      } else {
        for (const Option *o=standard;o->name;o++) {
          if (!o->name[0]) continue;
          int enabled=option(sh,o,-1);
          if (on) io_printf(io,"%-15s\t%s\n",o->name,enabled?"on":"off");
          else io_printf(io,"set %co %s\n",enabled?'-':'+',o->name);
        }
      }
    }
  }
  if (clear || i<argc) sb_set_pos(sh,argv+i,argc-i);
  if (argc==1) for (int k=0;k<sh->nvars;k++)
    io_printf(io,"%s=%s\n",sh->vars[k].name,sh->vars[k].value);
  return 0;
}

int bi_shopt(Shell *sh,char **argv,int argc,IO *io) {
  int set=-1,quiet=0,print=0,i=1,failed=0;
  const Option *list=extended;
  for (;i<argc && argv[i][0]=='-';i++) {
    if (!strcmp(argv[i],"--")) { i++; break; }
    for (const char *p=argv[i]+1;*p;p++) {
      if (*p=='q') quiet=1;
      else if (*p=='p') print=1;
      else if (*p=='o') list=standard;
      else if (*p=='s' || *p=='u') {
        if (set!=-1 && set!=(*p=='s')) return 1;
        set=*p=='s';
      } else { io_eprintf(io,"shopt: invalid option -%c\n",*p); return 2; }
    }
  }
  int all=i==argc;
  do {
    const Option *o=list;
    if (!all) while (o->name && strcmp(o->name,argv[i])) o++;
    if (!o->name) {
      io_eprintf(io,"shopt: %s: invalid shell option name\n",argv[i]);
      failed=1;
    } else for (;o->name;o++) {
      if (!o->name[0]) continue;
      int enabled=option(sh,o,all?-1:set);
      if (all && set!=-1 && enabled!=set) continue;
      if (!all && set==-1 && !enabled) failed=1;
      if (!quiet && (all || set==-1)) {
        if (print) io_printf(io,"shopt %s-%c %s\n",list==standard?"-o ":"",enabled?'s':'u',o->name);
        else io_printf(io,"%-15s\t%s\n",o->name,enabled?"on":"off");
      }
      if (!all) break;
    }
  } while (!all && ++i<argc);
  return failed;
}

/* OPTIND is one based. While scanning a cluster it stays on the current
 * argument. Assigning OPTIND externally restarts at the first option. */
int bi_getopts(Shell *sh,char **argv,int argc,IO *io) {
  if (argc<3 || !sb_var_is_name(argv[2],strlen(argv[2]))) {
    io_ewrites(io,"getopts: expected optstring name [arg ...]\n");
    return 2;
  }
  const char *opts=argv[1], *name=argv[2], *v=sb_var_get(sh,"OPTIND");
  int silent=*opts==':';
  if (silent) opts++;
  char **args=argc>3 ? argv+3 : sh->pos;
  int n=argc>3 ? argc-3 : sh->npos;
  long at=v?strtol(v,NULL,10):1;
  if (at<1) at=1;
  const char *a=at<=n ? args[at-1] : NULL;
  size_t offset=sh->option_offset;
  if (a && offset>=strlen(a)) offset=0;
  int done=!a || a[0]!='-' || !a[1] || !strcmp(a,"--");
  char key[2]={'?',0},bad[2]={0};
  const char *arg=NULL;
  if (done) {
    if (a && !strcmp(a,"--")) at++;
    offset=0;
  } else {
    if (!offset) offset=1;
    key[0]=bad[0]=a[offset++];
    const char *spec=key[0]==':' ? NULL : strchr(opts,key[0]);
    if (spec && spec[1]==':') {
      at++;
      if (a[offset]) arg=a+offset;
      else if (at<=n) arg=args[at++-1];
      else {
        key[0]=silent?':':'?';
        if (silent) arg=bad;
        else io_eprintf(io,"getopts: option requires an argument -- %s\n",bad);
      }
      offset=0;
    } else {
      if (!a[offset]) { at++; offset=0; }
      if (!spec) {
        key[0]='?';
        if (silent) arg=bad;
        else io_eprintf(io,"getopts: illegal option -- %s\n",bad);
      }
    }
  }
  sb_var_set(sh,"OPTIND",sb_strfmt("%ld",at),-1);
  sh->option_offset=offset;
  if (arg) sb_var_set(sh,"OPTARG",arg,-1);
  else sb_var_unset(sh,"OPTARG");
  sb_var_set(sh,name,key,-1);
  return done;
}

/*
 * Syscall probe for the macOS runtime hard-link spike (design §4.2).
 * Compiled by hardlink-spike.test.ts with /usr/bin/clang; never shipped.
 * Every operation prints "<op> ok" or "<op> errno=<n>" and exits 0/1.
 */
#include <errno.h>
#include <fcntl.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/attr.h>
#include <sys/clonefile.h>
#include <sys/mount.h>
#include <sys/stat.h>
#include <sys/time.h>
#include <sys/xattr.h>
#include <unistd.h>

#ifndef F_MAKECOMPRESSED
#define F_MAKECOMPRESSED 80
#endif

extern int exchangedata(const char *, const char *, unsigned int);

static int report(const char *op, int rc) {
  if (rc == 0) {
    printf("%s ok\n", op);
    return 0;
  }
  printf("%s errno=%d\n", op, errno);
  return 1;
}

static int read_only_descriptor_op(const char *op, const char *path, const char *arg) {
  int fd = open(path, O_RDONLY);
  if (fd < 0) return report("ro-open", -1);
  struct timeval times[2] = {{1, 0}, {1, 0}};
  if (!strcmp(op, "ro-fchmod")) return report(op, fchmod(fd, 0600));
  if (!strcmp(op, "ro-futimes")) return report(op, futimes(fd, times));
  if (!strcmp(op, "ro-fsetxattr")) return report(op, fsetxattr(fd, "user.chili", "x", 1, 0, 0));
  if (!strcmp(op, "ro-fchflags")) return report(op, fchflags(fd, UF_HIDDEN));
  if (!strcmp(op, "ro-setprotclass")) return report(op, fcntl(fd, F_SETPROTECTIONCLASS, arg ? atoi(arg) : 4) < 0 ? -1 : 0);
  if (!strcmp(op, "ro-getprotclass")) {
    int value = fcntl(fd, F_GETPROTECTIONCLASS);
    if (value < 0) return report(op, -1);
    printf("class=%d\n", value);
    return 0;
  }
  if (!strcmp(op, "ro-makecompressed")) {
    uint32_t generation = 0;
    return report(op, fcntl(fd, F_MAKECOMPRESSED, &generation) < 0 ? -1 : 0);
  }
  if (!strcmp(op, "ro-fclonefileat")) return report(op, fclonefileat(fd, AT_FDCWD, arg, 0));
  fprintf(stderr, "unknown op %s\n", op);
  return 2;
}

int main(int argc, char **argv) {
  if (argc < 3) {
    fprintf(stderr, "usage: alias-probe <op> <path> [path|arg]\n");
    return 2;
  }
  const char *op = argv[1];
  const char *a = argv[2];
  const char *b = argc > 3 ? argv[3] : NULL;
  struct timeval times[2] = {{1, 0}, {1, 0}};
  if (!strcmp(op, "link")) return report(op, link(a, b));
  if (!strcmp(op, "linkat-follow")) return report(op, linkat(AT_FDCWD, a, AT_FDCWD, b, AT_SYMLINK_FOLLOW));
  if (!strcmp(op, "rename")) return report(op, rename(a, b));
  if (!strcmp(op, "swap")) return report(op, renamex_np(a, b, RENAME_SWAP));
  if (!strcmp(op, "exchangedata")) return report(op, exchangedata(a, b, 0));
  if (!strcmp(op, "clone")) return report(op, clonefile(a, b, 0));
  if (!strcmp(op, "append")) {
    int fd = open(a, O_WRONLY | O_APPEND);
    if (fd < 0) return report("append-open", -1);
    return report(op, write(fd, "PWNED\n", 6) == 6 ? 0 : -1);
  }
  if (!strcmp(op, "truncate")) return report(op, truncate(a, 0));
  if (!strcmp(op, "chmod")) return report(op, chmod(a, 0600));
  if (!strcmp(op, "utimes")) return report(op, utimes(a, times));
  if (!strcmp(op, "setxattr")) return report(op, setxattr(a, "user.chili", "x", 1, 0, 0));
  if (!strcmp(op, "chflags")) return report(op, chflags(a, UF_HIDDEN));
  if (!strcmp(op, "getprotclass-path")) {
    /* Reads the class without opening the file, so it also works for class A/B files while locked. */
    struct attrlist request = {0};
    request.bitmapcount = ATTR_BIT_MAP_COUNT;
    request.commonattr = ATTR_CMN_DATA_PROTECT_FLAGS;
    struct { uint32_t length; uint32_t flags; } __attribute__((aligned(4), packed)) reply;
    if (getattrlist(a, &request, &reply, sizeof(reply), FSOPT_NOFOLLOW) != 0) return report(op, -1);
    printf("class=%u\n", reply.flags & 0x1f);
    return 0;
  }
  if (!strcmp(op, "append-fd")) return report(op, write(atoi(a), "PWNED-FD\n", 9) == 9 ? 0 : -1);
  if (!strcmp(op, "ftruncate-fd")) return report(op, ftruncate(atoi(a), 0));
  if (!strncmp(op, "ro-", 3)) return read_only_descriptor_op(op, a, b);
  fprintf(stderr, "unknown op %s\n", op);
  return 2;
}

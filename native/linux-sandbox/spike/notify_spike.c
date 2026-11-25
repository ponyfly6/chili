// Spike 4: seccomp user-notify proxy for path-scoped AF_UNIX connect().
//
//   notify_spike outer <inplace|addfd|restricted> <allowed-path> -- <argv...>
//       Creates a control socketpair, runs argv with the sandbox end on fd 3,
//       receives the seccomp listener and answers connect() notifications.
//   notify_spike inner <inplace|addfd|restricted> -- <argv...>
//       Runs inside bwrap: installs the filter (with NEW_LISTENER unless
//       restricted), sends the listener to the outer process over fd 3, execs.
//   notify_spike epoll-client <path>
//       Registers a non-blocking AF_UNIX socket in epoll BEFORE connect(), then
//       waits for the server greeting. Shows whether fd replacement (ADDFD)
//       breaks event-loop clients that register first (Go, libuv-style).
//   notify_spike dgram-send <path>
//       Unconnected AF_UNIX datagram sendmsg() with msg_name (no connect()).
#define _GNU_SOURCE
#include <errno.h>
#include <fcntl.h>
#include <linux/audit.h>
#include <linux/filter.h>
#include <linux/seccomp.h>
#include <poll.h>
#include <signal.h>
#include <stddef.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/epoll.h>
#include <sys/ioctl.h>
#include <sys/prctl.h>
#include <sys/socket.h>
#include <sys/syscall.h>
#include <sys/un.h>
#include <sys/wait.h>
#include <unistd.h>

#if defined(__aarch64__)
#define ARCH AUDIT_ARCH_AARCH64
#elif defined(__x86_64__)
#define ARCH AUDIT_ARCH_X86_64
#else
#error unsupported arch
#endif

#ifndef SYS_pidfd_open
#define SYS_pidfd_open 434
#endif
#ifndef SYS_pidfd_getfd
#define SYS_pidfd_getfd 438
#endif

static void die(const char *what) {
  fprintf(stderr, "notify_spike: %s: %s\n", what, strerror(errno));
  exit(111);
}

#define DENY(nr) BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, (nr), 0, 1), BPF_STMT(BPF_RET | BPF_K, SECCOMP_RET_ERRNO | EPERM)

static int install_filter(int restricted) {
  struct sock_filter filter[] = {
      BPF_STMT(BPF_LD | BPF_W | BPF_ABS, offsetof(struct seccomp_data, arch)),
      BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, ARCH, 1, 0),
      BPF_STMT(BPF_RET | BPF_K, SECCOMP_RET_KILL_PROCESS),
      BPF_STMT(BPF_LD | BPF_W | BPF_ABS, offsetof(struct seccomp_data, nr)),
      // connect: user-notify (proxy) or EPERM (Codex Restricted).
      BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, __NR_connect, 0, 1),
      BPF_STMT(BPF_RET | BPF_K, restricted ? (SECCOMP_RET_ERRNO | EPERM) : SECCOMP_RET_USER_NOTIF),
      // socket/socketpair: only AF_UNIX.
      BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, __NR_socket, 1, 0),
      BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, __NR_socketpair, 0, 4),
      BPF_STMT(BPF_LD | BPF_W | BPF_ABS, offsetof(struct seccomp_data, args[0])),
      BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, AF_UNIX, 1, 0),
      BPF_STMT(BPF_RET | BPF_K, SECCOMP_RET_ERRNO | EPERM),
      BPF_STMT(BPF_RET | BPF_K, SECCOMP_RET_ALLOW),
      DENY(__NR_bind),
      DENY(__NR_listen),
      DENY(__NR_accept),
      DENY(__NR_accept4),
      DENY(__NR_sendto),
      DENY(__NR_sendmmsg),
      DENY(__NR_ptrace),
      DENY(__NR_process_vm_readv),
      DENY(__NR_process_vm_writev),
      DENY(__NR_io_uring_setup),
      DENY(__NR_io_uring_enter),
      DENY(__NR_io_uring_register),
      BPF_STMT(BPF_RET | BPF_K, SECCOMP_RET_ALLOW),
  };
  struct sock_fprog prog = {.len = sizeof(filter) / sizeof(filter[0]), .filter = filter};
  if (prctl(PR_SET_NO_NEW_PRIVS, 1, 0, 0, 0) != 0) die("no_new_privs");
  unsigned int flags = restricted ? 0 : SECCOMP_FILTER_FLAG_NEW_LISTENER;
  int fd = (int)syscall(SYS_seccomp, SECCOMP_SET_MODE_FILTER, flags, &prog);
  if (fd < 0) die("seccomp(SET_MODE_FILTER)");
  return fd;
}

static void send_fd(int sock, int fd) {
  char byte = 'L';
  struct iovec iov = {.iov_base = &byte, .iov_len = 1};
  union { char buf[CMSG_SPACE(sizeof(int))]; struct cmsghdr align; } u;
  struct msghdr msg = {.msg_iov = &iov, .msg_iovlen = 1, .msg_control = u.buf, .msg_controllen = sizeof(u.buf)};
  struct cmsghdr *c = CMSG_FIRSTHDR(&msg);
  c->cmsg_level = SOL_SOCKET;
  c->cmsg_type = SCM_RIGHTS;
  c->cmsg_len = CMSG_LEN(sizeof(int));
  memcpy(CMSG_DATA(c), &fd, sizeof(int));
  if (sendmsg(sock, &msg, 0) != 1) die("sendmsg(listener)");
}

static int recv_fd(int sock) {
  char byte;
  struct iovec iov = {.iov_base = &byte, .iov_len = 1};
  union { char buf[CMSG_SPACE(sizeof(int))]; struct cmsghdr align; } u;
  struct msghdr msg = {.msg_iov = &iov, .msg_iovlen = 1, .msg_control = u.buf, .msg_controllen = sizeof(u.buf)};
  ssize_t n = recvmsg(sock, &msg, MSG_CMSG_CLOEXEC);
  if (n <= 0) return -1;
  struct cmsghdr *c = CMSG_FIRSTHDR(&msg);
  if (!c || c->cmsg_type != SCM_RIGHTS) return -1;
  int fd;
  memcpy(&fd, CMSG_DATA(c), sizeof(int));
  return fd;
}

static int mode_of(const char *s) {
  if (!strcmp(s, "inplace")) return 0;
  if (!strcmp(s, "addfd")) return 1;
  if (!strcmp(s, "restricted")) return 2;
  fprintf(stderr, "bad mode %s\n", s);
  exit(2);
}

static int inner(int mode, char **argv) {
  int listener = install_filter(mode == 2);
  if (mode != 2) {
    send_fd(3, listener);
    close(listener);
  }
  close(3);
  execvp(argv[0], argv);
  die("execvp");
  return 1;
}

static int notify_id_valid(int listener, uint64_t id) {
  return ioctl(listener, SECCOMP_IOCTL_NOTIF_ID_VALID, &id) == 0;
}

static void serve(int listener, int mode, const char *allowed) {
  struct seccomp_notif_sizes sizes;
  if (syscall(SYS_seccomp, SECCOMP_GET_NOTIF_SIZES, 0, &sizes) != 0) die("GET_NOTIF_SIZES");
  struct seccomp_notif *req = calloc(1, sizes.seccomp_notif);
  struct seccomp_notif_resp *resp = calloc(1, sizes.seccomp_notif_resp);
  for (;;) {
    struct pollfd pfd = {.fd = listener, .events = POLLIN};
    if (poll(&pfd, 1, -1) < 0 && errno != EINTR) return;
    if (pfd.revents & POLLHUP) return;  // every filtered task has exited
    memset(req, 0, sizes.seccomp_notif);
    if (ioctl(listener, SECCOMP_IOCTL_NOTIF_RECV, req) != 0) {
      if (errno == EINTR) continue;
      if (errno == ENOENT) continue;  // tracee died before we read it
      return;                          // listener closed: all filtered tasks gone
    }
    memset(resp, 0, sizes.seccomp_notif_resp);
    resp->id = req->id;
    resp->error = -EACCES;
    int target_fd = (int)req->data.args[0];
    uint64_t addr = req->data.args[1];
    size_t len = (size_t)req->data.args[2];
    struct sockaddr_un sun;
    memset(&sun, 0, sizeof(sun));
    if (len > sizeof(sun)) len = sizeof(sun);
    char mempath[64];
    snprintf(mempath, sizeof(mempath), "/proc/%d/mem", req->pid);
    int mem = open(mempath, O_RDONLY | O_CLOEXEC);
    ssize_t got = mem >= 0 ? pread(mem, &sun, len, (off_t)addr) : -1;
    int mem_errno = errno;
    if (mem >= 0) close(mem);
    // The pid in the notification may have been recycled; only trust the
    // memory we read if the notification is still pending afterwards.
    if (!notify_id_valid(listener, req->id)) {
      fprintf(stderr, "[sup] notification %llu no longer valid\n", (unsigned long long)req->id);
      continue;
    }
    if (got < (ssize_t)offsetof(struct sockaddr_un, sun_path)) {
      fprintf(stderr, "[sup] could not read sockaddr from pid %d: %s\n", req->pid, strerror(mem_errno));
    } else if (sun.sun_family != AF_UNIX) {
      fprintf(stderr, "[sup] deny family=%d\n", sun.sun_family);
    } else {
      sun.sun_path[sizeof(sun.sun_path) - 1] = 0;
      int abstract = sun.sun_path[0] == 0;
      if (!abstract && strcmp(sun.sun_path, allowed) == 0) {
        struct sockaddr_un host = {.sun_family = AF_UNIX};
        strncpy(host.sun_path, allowed, sizeof(host.sun_path) - 1);
        if (mode == 0) {
          int pidfd = (int)syscall(SYS_pidfd_open, req->pid, 0);
          if (pidfd < 0 || !notify_id_valid(listener, req->id)) {
            fprintf(stderr, "[sup] pidfd_open failed: %s\n", strerror(errno));
          } else {
            int dup = (int)syscall(SYS_pidfd_getfd, pidfd, target_fd, 0);
            if (dup < 0) {
              resp->error = -errno;
              fprintf(stderr, "[sup] pidfd_getfd failed: %s\n", strerror(errno));
            } else if (connect(dup, (struct sockaddr *)&host, sizeof(host)) != 0) {
              resp->error = -errno;
              fprintf(stderr, "[sup] in-place connect failed: %s\n", strerror(errno));
            } else {
              resp->error = 0;
              resp->val = 0;
              fprintf(stderr, "[sup] allow in-place %s (pid %d fd %d)\n", allowed, req->pid, target_fd);
            }
            if (dup >= 0) close(dup);
          }
          if (pidfd >= 0) close(pidfd);
        } else {
          int s = socket(AF_UNIX, SOCK_STREAM | SOCK_CLOEXEC, 0);
          if (connect(s, (struct sockaddr *)&host, sizeof(host)) != 0) {
            resp->error = -errno;
            fprintf(stderr, "[sup] supervisor connect failed: %s\n", strerror(errno));
          } else {
            struct seccomp_notif_addfd add = {
                .id = req->id, .flags = SECCOMP_ADDFD_FLAG_SETFD, .srcfd = (uint32_t)s, .newfd = (uint32_t)target_fd, .newfd_flags = 0};
            int r = ioctl(listener, SECCOMP_IOCTL_NOTIF_ADDFD, &add);
            if (r < 0) {
              resp->error = -errno;
              fprintf(stderr, "[sup] ADDFD failed: %s\n", strerror(errno));
            } else {
              resp->error = 0;
              resp->val = 0;
              fprintf(stderr, "[sup] allow addfd %s -> tracee fd %d (ioctl=%d)\n", allowed, target_fd, r);
            }
          }
          close(s);
        }
      } else {
        fprintf(stderr, "[sup] deny AF_UNIX %s%s\n", abstract ? "@" : "", abstract ? sun.sun_path + 1 : sun.sun_path);
      }
    }
    if (ioctl(listener, SECCOMP_IOCTL_NOTIF_SEND, resp) != 0)
      fprintf(stderr, "[sup] NOTIF_SEND: %s\n", strerror(errno));
  }
}

static int outer(int mode, const char *allowed, char **argv) {
  int sp[2];
  if (socketpair(AF_UNIX, SOCK_STREAM | SOCK_CLOEXEC, 0, sp) != 0) die("socketpair");
  pid_t child = fork();
  if (child < 0) die("fork");
  if (child == 0) {
    if (dup2(sp[1], 3) < 0) die("dup2");  // dup2 clears CLOEXEC on fd 3
    execvp(argv[0], argv);
    die("execvp child");
  }
  close(sp[1]);
  if (mode != 2) {
    int listener = recv_fd(sp[0]);
    if (listener < 0) {
      fprintf(stderr, "[sup] no listener received\n");
    } else {
      pid_t server = fork();
      if (server == 0) {
        serve(listener, mode, allowed);
        _exit(0);
      }
      close(listener);
    }
  }
  close(sp[0]);
  int status = 0;
  waitpid(child, &status, 0);
  return WIFEXITED(status) ? WEXITSTATUS(status) : 128 + WTERMSIG(status);
}

static int epoll_client(const char *path) {
  int s = socket(AF_UNIX, SOCK_STREAM | SOCK_NONBLOCK | SOCK_CLOEXEC, 0);
  if (s < 0) die("socket");
  int ep = epoll_create1(EPOLL_CLOEXEC);
  struct epoll_event ev = {.events = EPOLLIN, .data.fd = s};
  if (epoll_ctl(ep, EPOLL_CTL_ADD, s, &ev) != 0) die("epoll_ctl");
  struct sockaddr_un a = {.sun_family = AF_UNIX};
  strncpy(a.sun_path, path, sizeof(a.sun_path) - 1);
  if (connect(s, (struct sockaddr *)&a, sizeof(a)) != 0 && errno != EINPROGRESS) {
    printf("epoll-client: connect failed: %s\n", strerror(errno));
    return 1;
  }
  int flags = fcntl(s, F_GETFL);
  struct epoll_event out;
  int n = epoll_wait(ep, &out, 1, 2000);
  char buf[64] = {0};
  ssize_t r = read(s, buf, sizeof(buf) - 1);
  printf("epoll-client: O_NONBLOCK=%d epoll_wait=%d read=%zd data=%s\n", (flags & O_NONBLOCK) != 0, n, r, r > 0 ? buf : strerror(errno));
  return n == 1 ? 0 : 3;
}

static int dgram_send(const char *path) {
  int s = socket(AF_UNIX, SOCK_DGRAM | SOCK_CLOEXEC, 0);
  if (s < 0) {
    printf("dgram-send: socket(AF_UNIX, SOCK_DGRAM) failed: %s\n", strerror(errno));
    return 1;
  }
  struct sockaddr_un a = {.sun_family = AF_UNIX};
  strncpy(a.sun_path, path, sizeof(a.sun_path) - 1);
  char msg[] = "dgram-from-sandbox";
  struct iovec iov = {.iov_base = msg, .iov_len = sizeof(msg) - 1};
  struct msghdr mh = {.msg_name = &a, .msg_namelen = sizeof(a), .msg_iov = &iov, .msg_iovlen = 1};
  ssize_t n = sendmsg(s, &mh, 0);
  printf("dgram-send: sendmsg=%zd %s\n", n, n < 0 ? strerror(errno) : "delivered");
  return n < 0 ? 1 : 0;
}

int main(int argc, char **argv) {
  if (argc >= 3 && !strcmp(argv[1], "epoll-client")) return epoll_client(argv[2]);
  if (argc >= 3 && !strcmp(argv[1], "dgram-send")) return dgram_send(argv[2]);
  if (argc >= 5 && !strcmp(argv[1], "inner") && !strcmp(argv[3], "--")) return inner(mode_of(argv[2]), argv + 4);
  if (argc >= 6 && !strcmp(argv[1], "outer") && !strcmp(argv[4], "--")) return outer(mode_of(argv[2]), argv[3], argv + 5);
  fprintf(stderr, "usage: see source header\n");
  return 2;
}

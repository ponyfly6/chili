/* Socket-family probe for session-loopback tests (socket-families.test.ts). Compiled at test time; never shipped. */
#include <errno.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>
#include <sys/socket.h>
#include <sys/ioctl.h>
#include <sys/kern_control.h>
#include <sys/sys_domain.h>
#include <sys/un.h>
#include <net/route.h>
#include <net/if.h>
#include <netinet/in.h>
#include <netinet/ip_icmp.h>
#include <netinet/icmp6.h>
#include <arpa/inet.h>
#include <sys/time.h>
#ifndef AF_NDRV
#define AF_NDRV 27
#endif
#ifndef AF_VSOCK
#define AF_VSOCK 40
#endif
static void out(const char *op, int rc) { if (rc >= 0) printf("%s ok\n", op); else printf("%s errno=%d(%s)\n", op, errno, strerror(errno)); }
static unsigned short cksum(void *b, int len) { unsigned short *p = b; unsigned sum = 0; for (; len > 1; len -= 2) sum += *p++; if (len) sum += *(unsigned char *)p; sum = (sum >> 16) + (sum & 0xffff); sum += sum >> 16; return ~sum; }
int main(int argc, char **argv) {
  const char *op = argv[1];
  if (!strcmp(op, "system-control")) {
    int s = socket(PF_SYSTEM, SOCK_DGRAM, SYSPROTO_CONTROL); out("socket(AF_SYSTEM,ctl)", s); if (s < 0) return 0;
    struct ctl_info info = {0}; strlcpy(info.ctl_name, argc > 2 ? argv[2] : "com.apple.net.utun_control", sizeof info.ctl_name);
    out("ioctl(CTLIOCGINFO)", ioctl(s, CTLIOCGINFO, &info));
    struct sockaddr_ctl sc = { .sc_len = sizeof sc, .sc_family = AF_SYSTEM, .ss_sysaddr = AF_SYS_CONTROL, .sc_id = info.ctl_id, .sc_unit = 0 };
    out("connect(AF_SYSTEM)", connect(s, (struct sockaddr *)&sc, sizeof sc)); return 0;
  }
  if (!strcmp(op, "system-event")) { int s = socket(PF_SYSTEM, SOCK_RAW, SYSPROTO_EVENT); out("socket(AF_SYSTEM,event)", s); return 0; }
  if (!strcmp(op, "route")) {
    int s = socket(PF_ROUTE, SOCK_RAW, 0); out("socket(AF_ROUTE)", s); if (s < 0) return 0;
    struct { struct rt_msghdr h; struct sockaddr_in dst; } m = {0};
    m.h.rtm_msglen = sizeof m; m.h.rtm_version = RTM_VERSION; m.h.rtm_type = RTM_GET; m.h.rtm_addrs = RTA_DST; m.h.rtm_seq = 1; m.h.rtm_pid = getpid();
    m.dst.sin_len = sizeof m.dst; m.dst.sin_family = AF_INET; m.dst.sin_addr.s_addr = inet_addr("127.0.0.1");
    out("write(AF_ROUTE,RTM_GET)", (int)write(s, &m, sizeof m)); return 0;
  }
  if (!strcmp(op, "ndrv")) { int s = socket(AF_NDRV, SOCK_RAW, 0); out("socket(AF_NDRV)", s); return 0; }
  if (!strcmp(op, "vsock")) { int s = socket(AF_VSOCK, SOCK_STREAM, 0); out("socket(AF_VSOCK)", s); return 0; }
  if (!strcmp(op, "raw-ip")) { int s = socket(AF_INET, SOCK_RAW, IPPROTO_ICMP); out("socket(AF_INET,RAW)", s); return 0; }
  if (!strcmp(op, "icmp4")) {
    int s = socket(AF_INET, SOCK_DGRAM, IPPROTO_ICMP); out("socket(AF_INET,DGRAM,ICMP)", s); if (s < 0) return 0;
    struct sockaddr_in to = { .sin_len = sizeof to, .sin_family = AF_INET }; inet_pton(AF_INET, argv[2], &to.sin_addr);
    struct icmp pkt = {0}; pkt.icmp_type = ICMP_ECHO; pkt.icmp_id = htons(getpid() & 0xffff); pkt.icmp_seq = htons(1); pkt.icmp_cksum = cksum(&pkt, 8);
    out("sendto(ICMP echo)", (int)sendto(s, &pkt, 8, 0, (struct sockaddr *)&to, sizeof to));
    struct timeval tv = {1, 0}; setsockopt(s, SOL_SOCKET, SO_RCVTIMEO, &tv, sizeof tv);
    char buf[512]; int n = (int)recv(s, buf, sizeof buf, 0); out("recv(ICMP reply)", n); return 0;
  }
  if (!strcmp(op, "icmp6")) {
    int s = socket(AF_INET6, SOCK_DGRAM, IPPROTO_ICMPV6); out("socket(AF_INET6,DGRAM,ICMPV6)", s); if (s < 0) return 0;
    struct sockaddr_in6 to = { .sin6_len = sizeof to, .sin6_family = AF_INET6 }; inet_pton(AF_INET6, argv[2], &to.sin6_addr);
    struct icmp6_hdr pkt = {0}; pkt.icmp6_type = ICMP6_ECHO_REQUEST; pkt.icmp6_id = htons(getpid() & 0xffff); pkt.icmp6_seq = htons(1);
    out("sendto(ICMPv6 echo)", (int)sendto(s, &pkt, sizeof pkt, 0, (struct sockaddr *)&to, sizeof to));
    struct timeval tv = {1, 0}; setsockopt(s, SOL_SOCKET, SO_RCVTIMEO, &tv, sizeof tv);
    char buf[512]; int n = (int)recv(s, buf, sizeof buf, 0); out("recv(ICMPv6 reply)", n); return 0;
  }
  if (!strcmp(op, "unix-dgram")) {
    int s = socket(AF_UNIX, SOCK_DGRAM, 0); out("socket(AF_UNIX,DGRAM)", s); if (s < 0) return 0;
    struct sockaddr_un to = { .sun_family = AF_UNIX }; strlcpy(to.sun_path, argv[2], sizeof to.sun_path);
    out("sendto(AF_UNIX dgram)", (int)sendto(s, "x", 1, 0, (struct sockaddr *)&to, sizeof to)); return 0;
  }
  fprintf(stderr, "unknown op\n"); return 2;
}

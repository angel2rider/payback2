/* native_net_harness.c — loopback proof for the guest transport shims.
 *
 * Includes port/src/shims.c directly so the static shim_* entry points the
 * guest PLT/oracle slots resolve to are exercised exactly as written,
 * through Linux/Bionic-shaped arguments (sockaddr LE16 family, Linux
 * SOL_SOCKET/SO_* numbers, Linux ioctl codes, guest addrinfo offsets).
 * The peer side uses plain host sockets on 127.0.0.1. No external network:
 * names used are "localhost", numeric "127.0.0.1", and NULL/NULL.
 *
 * This proves the shim transport lifecycle only; it does not drive the
 * guest binary or any Photon server (see MULTIPLAYER_NATIVE_TRANSPORT.md).
 */
#include <errno.h>
#include <stdint.h>
#include <stdio.h>
#include <string.h>
#include <stdlib.h>
#include <unistd.h>
#include <sys/socket.h>
#include <sys/time.h>
#include <sys/ioctl.h>
#include <netinet/in.h>
#include <arpa/inet.h>
#include <netdb.h>

#include "../src/pb.h"
pb_image PB;
int *pb_errno_ptr(void) { return &errno; }  /* no guest TCB in this harness */

#include "../src/shims.c"

static int failures;
#define CHECK(cond, ...) do { \
    if (!(cond)) { printf("FAIL %s:%d: ", __FILE__, __LINE__); printf(__VA_ARGS__); printf("\n"); failures++; } \
    else { printf("ok: "); printf(__VA_ARGS__); printf("\n"); } \
} while (0)

/* Build a Linux-layout sockaddr_in (family LE16 @0, port BE @2, addr @4). */
static void linux_in(uint8_t *sa, const char *ip, uint16_t port_be_bytes_order)
{
    memset(sa, 0, 16);
    sa[0] = 2; sa[1] = 0;
    sa[2] = (uint8_t)(port_be_bytes_order >> 8);
    sa[3] = (uint8_t)(port_be_bytes_order & 0xff);
    inet_pton(AF_INET, ip, sa + 4);
}

static uint16_t host_listener_port(int fd)
{
    struct sockaddr_in sin;
    socklen_t sl = sizeof sin;
    if (getsockname(fd, (struct sockaddr *)&sin, &sl) != 0) return 0;
    return ntohs(sin.sin_port);
}

static int wait_readable_guest(int fd, int sec)
{
    /* Guest fd_set: 16 x uint64, bit fd set the way the SDK sets it. */
    uint64_t set[16];
    memset(set, 0, sizeof set);
    set[fd / 64] |= (uint64_t)1 << (fd % 64);
    struct timeval tv = { sec, 0 };
    return shim_select(fd + 1, set, NULL, NULL, &tv);
}

int main(void)
{
    /* ---- 1. getaddrinfo: localhost, guest layout ---------------------- */
    {
        uint8_t hints[56];
        memset(hints, 0, sizeof hints);
        /* family@+4 = AF_INET(2), socktype@+8 = SOCK_DGRAM(2) */
        *(int32_t *)(hints + 4) = 2;
        *(int32_t *)(hints + 8) = 2;
        void *res = (void *)0x1;
        int rc = shim_getaddrinfo("localhost", NULL, hints, &res);
        CHECK(rc == 0 && res && res != (void *)0x1, "getaddrinfo(localhost) rc=%d res=%p", rc, res);
        if (rc == 0 && res) {
            int32_t fam = *(int32_t *)((char *)res + 4);
            void *addr = *(void **)((char *)res + 0x20);
            CHECK(fam == 2, "guest ai_family@+4 == 2 (got %d)", fam);
            CHECK(addr != NULL, "guest ai_addr@+0x20 non-null");
            if (addr) {
                const uint8_t *sa = addr;
                CHECK(sa[0] == 2 && sa[1] == 0, "sockaddr family LE16 == 2 (got %d,%d)", sa[0], sa[1]);
                char ip[64] = {0};
                inet_ntop(AF_INET, sa + 4, ip, sizeof ip);
                CHECK(!strcmp(ip, "127.0.0.1"), "localhost -> %s", ip);
            }
        }
        shim_freeaddrinfo(res);
        shim_freeaddrinfo(NULL);
        printf("ok: freeaddrinfo(list) + freeaddrinfo(NULL) no crash\n");
    }
    /* ---- 1b. getaddrinfo error mapping (no network: NULL/NULL) -------- */
    {
        void *res = (void *)0x1;
        int rc = shim_getaddrinfo(NULL, NULL, NULL, &res);
        CHECK(rc == -2 && res == NULL, "getaddrinfo(NULL,NULL) -> EAI_NONAME linux -2 (got %d res=%p)", rc, res);
    }
    /* ---- 1c. numeric loopback, guest zeroed hints shape --------------- */
    {
        uint8_t hints[56];
        memset(hints, 0, sizeof hints);
        void *res = NULL;
        int rc = shim_getaddrinfo("127.0.0.1", "5055", hints, &res);
        CHECK(rc == 0 && res != NULL, "getaddrinfo(127.0.0.1,5055) rc=%d", rc);
        if (res) {
            void *addr = *(void **)((char *)res + 0x20);
            const uint8_t *sa = addr;
            /* service port must be in network byte order at +2: 5055=0x13BF */
            CHECK(addr && sa[2] == 0x13 && sa[3] == 0xBF, "service port BE bytes 13 BF (got %02x %02x)",
                  addr ? sa[2] : 0, addr ? sa[3] : 0);
            shim_freeaddrinfo(res);
        }
    }

    /* ---- 2. UDP connected send/recv to loopback echo peer ------------- */
    {
        int peer = socket(AF_INET, SOCK_DGRAM, 0);
        struct sockaddr_in pin;
        memset(&pin, 0, sizeof pin);
        pin.sin_family = AF_INET;
        inet_pton(AF_INET, "127.0.0.1", &pin.sin_addr);
        pin.sin_port = 0;
        CHECK(bind(peer, (struct sockaddr *)&pin, sizeof pin) == 0, "udp peer bind");
        uint16_t pport = host_listener_port(peer);

        int g = shim_socket(2 /*AF_INET*/, 2 /*SOCK_DGRAM*/, 17 /*IPPROTO_UDP*/);
        CHECK(g >= 0, "guest socket(UDP) fd=%d", g);
        int one = 1;
        /* Linux SOL_SOCKET=1, SO_REUSEADDR=2 must reach Darwin correctly */
        CHECK(shim_setsockopt(g, 1, 2, &one, sizeof one) == 0, "guest setsockopt(SO_REUSEADDR linux)");
        int got = 0; unsigned glen = sizeof got;
        /* Darwin returns flag-mask 4 (not Linux 1) for SO_REUSEADDR on
         * UDP getsockopt; nonzero proves the Linux optname reached the
         * right Darwin option. */
        CHECK(shim_getsockopt(g, 1, 2, &got, &glen) == 0 && got != 0,
              "guest getsockopt(SO_REUSEADDR) -> %d (Darwin flag mask)", got);

        uint8_t sa[16];
        linux_in(sa, "127.0.0.1", pport);
        CHECK(shim_connect(g, sa, sizeof sa) == 0, "guest connect(UDP loopback:%u)", pport);
        CHECK(shim_send(g, "ping-udp", 8, 0) == 8, "guest send(udp)");

        char buf[64];
        struct sockaddr_in from; socklen_t fl = sizeof from;
        ssize_t n = recvfrom(peer, buf, sizeof buf, 0, (struct sockaddr *)&from, &fl);
        CHECK(n == 8 && !memcmp(buf, "ping-udp", 8), "peer recvfrom udp n=%zd", n);
        CHECK(sendto(peer, "pong-udp", 8, 0, (struct sockaddr *)&from, fl) == 8, "peer sendto reply");

        CHECK(wait_readable_guest(g, 2) > 0, "guest select(udp readable)");
        errno = 0;
        n = shim_recv(g, buf, sizeof buf, 0);
        CHECK(n == 8 && !memcmp(buf, "pong-udp", 8), "guest recv(udp) n=%zd", n);
        close(g); close(peer);
    }

    /* ---- 3. EAGAIN errno translation (Darwin 35 -> Linux 11) ---------- */
    {
        int g = shim_socket(2, 2 | 0x800 /*SOCK_NONBLOCK*/, 17);
        CHECK(g >= 0, "guest socket(nonblock udp) fd=%d", g);
        uint8_t sa[16];
        linux_in(sa, "127.0.0.1", 9);
        shim_connect(g, sa, sizeof sa);
        char buf[16];
        errno = 0;
        ssize_t n = shim_recv(g, buf, sizeof buf, 0);
        /* pb_errno_ptr()==&errno here, so errno holds the Linux code */
        CHECK(n == -1 && errno == 11, "guest recv(empty nonblock): rc=%zd errno=%d (want -1/11 EAGAIN-linux)", n, errno);
        errno = 0;
        close(g);
    }

    /* ---- 4. TCP connect/send/recv + select + ioctl(FIONREAD) ---------- */
    {
        int lst = socket(AF_INET, SOCK_STREAM, 0);
        int one = 1;
        setsockopt(lst, SOL_SOCKET, SO_REUSEADDR, &one, sizeof one);
        struct sockaddr_in sin;
        memset(&sin, 0, sizeof sin);
        sin.sin_family = AF_INET;
        inet_pton(AF_INET, "127.0.0.1", &sin.sin_addr);
        sin.sin_port = 0;
        CHECK(bind(lst, (struct sockaddr *)&sin, sizeof sin) == 0, "tcp peer bind");
        CHECK(listen(lst, 4) == 0, "tcp peer listen");
        uint16_t tport = host_listener_port(lst);

        int g = shim_socket(2, 1 /*SOCK_STREAM*/, 6 /*IPPROTO_TCP*/);
        CHECK(g >= 0, "guest socket(TCP) fd=%d", g);
        uint8_t sa[16];
        linux_in(sa, "127.0.0.1", tport);
        CHECK(shim_connect(g, sa, sizeof sa) == 0, "guest connect(TCP loopback:%u)", tport);

        int acc = accept(lst, NULL, NULL);
        CHECK(acc >= 0, "tcp peer accept");

        /* getpeername via guest wrapper reports the listener port, Linux layout */
        uint8_t pa[16];
        unsigned palen = sizeof pa;
        CHECK(shim_getpeername(g, pa, &palen) == 0 && palen == 16 &&
              pa[0] == 2 && pa[2] == (uint8_t)(tport >> 8) && pa[3] == (uint8_t)tport,
              "guest getpeername port=%u len=%u fam=%d", tport, palen, pa[0]);

        CHECK(shim_send(g, "ping-tcp", 8, 0) == 8, "guest send(tcp)");
        char buf[64];
        ssize_t n = recv(acc, buf, sizeof buf, 0);
        CHECK(n == 8 && !memcmp(buf, "ping-tcp", 8), "peer recv(tcp) n=%zd", n);
        CHECK(send(acc, "pong-tcp", 8, 0) == 8, "peer send(tcp) reply");

        CHECK(wait_readable_guest(g, 2) > 0, "guest select(tcp readable)");
        int avail = -1;
        CHECK(shim_ioctl(g, 0x541B /*linux FIONREAD*/, &avail) == 0 && avail == 8,
              "guest ioctl(FIONREAD linux 0x541b) -> %d bytes", avail);
        n = shim_recv(g, buf, sizeof buf, 0);
        CHECK(n == 8 && !memcmp(buf, "pong-tcp", 8), "guest recv(tcp) n=%zd", n);

        int soerr = -1; unsigned elen = sizeof soerr;
        CHECK(shim_getsockopt(g, 1 /*SOL_SOCKET*/, 4 /*SO_ERROR*/, &soerr, &elen) == 0 && soerr == 0,
              "guest getsockopt(SO_ERROR linux) -> %d", soerr);
        close(g); close(acc); close(lst);
    }

    /* ---- 5. PB_NET_SINKHOLE=1 (only when set in the environment) ------
     * Fail-closed proof: a name that would fail/slow real DNS and a
     * TEST-NET destination that must never be dialed. In sinkhole mode
     * getaddrinfo synthesises loopback without the host resolver and
     * connect/sendto refuse with Linux ENETUNREACH (101) before any host
     * call; loopback connect still works. Skipped (existing suite only)
     * when PB_NET_SINKHOLE is unset/0 at launch (the C2 control run). */
    if (pb_net_sinkhole()) {
        /* 5a. nonexistent.invalid -> instant synth 127.0.0.1, port kept */
        {
            uint8_t hints[56];
            memset(hints, 0, sizeof hints);
            *(int32_t *)(hints + 4) = 2;    /* AF_INET */
            *(int32_t *)(hints + 8) = 2;    /* SOCK_DGRAM */
            *(int32_t *)(hints + 12) = 17;  /* IPPROTO_UDP */
            void *res = NULL;
            struct timeval t0, t1;
            gettimeofday(&t0, NULL);
            int rc = shim_getaddrinfo("nonexistent.invalid", "5055", hints, &res);
            gettimeofday(&t1, NULL);
            double el = (t1.tv_sec - t0.tv_sec) + (t1.tv_usec - t0.tv_usec) / 1e6;
            CHECK(rc == 0 && res != NULL,
                  "sinkhole getaddrinfo(nonexistent.invalid) rc=%d (host DNS must not run)", rc);
            CHECK(el < 2.0, "sinkhole getaddrinfo(nonexistent.invalid) instant (%.3fs)", el);
            if (res) {
                int32_t fam = *(int32_t *)((char *)res + 4);
                const uint8_t *sa = *(void **)((char *)res + 0x20);
                CHECK(fam == 2 && sa && sa[0] == 2 && sa[1] == 0,
                      "sinkhole synth ai_family==2 (got %d)", fam);
                CHECK(sa && sa[4] == 127 && sa[5] == 0 && sa[6] == 0 && sa[7] == 1,
                      "sinkhole synth addr==127.0.0.1 (got %d.%d.%d.%d)",
                      sa ? sa[4] : -1, sa ? sa[5] : -1, sa ? sa[6] : -1, sa ? sa[7] : -1);
                CHECK(sa && sa[2] == 0x13 && sa[3] == 0xBF,
                      "sinkhole synth port bytes 13 BF (5055) (got %02x %02x)",
                      sa ? sa[2] : 0, sa ? sa[3] : 0);
                shim_freeaddrinfo(res);
            }
        }
        /* 5b. AF_INET6 hints -> synth ::1, ai_family 10 */
        {
            uint8_t hints[56];
            memset(hints, 0, sizeof hints);
            *(int32_t *)(hints + 4) = 10;   /* AF_INET6 */
            *(int32_t *)(hints + 8) = 1;    /* SOCK_STREAM */
            *(int32_t *)(hints + 12) = 6;   /* IPPROTO_TCP */
            void *res = NULL;
            int rc = shim_getaddrinfo("nonexistent.invalid", "5055", hints, &res);
            CHECK(rc == 0 && res != NULL, "sinkhole getaddrinfo(v6 hints) rc=%d", rc);
            if (res) {
                int32_t fam = *(int32_t *)((char *)res + 4);
                const uint8_t *sa = *(void **)((char *)res + 0x20);
                int zeros = 1, i;
                if (sa) for (i = 8; i < 23; i++) if (sa[i]) zeros = 0;
                CHECK(fam == 10 && sa && sa[0] == 10 && sa[1] == 0,
                      "sinkhole synth v6 ai_family==10 (got %d)", fam);
                CHECK(sa && zeros && sa[23] == 1,
                      "sinkhole synth addr==::1");
                CHECK(sa && sa[2] == 0x13 && sa[3] == 0xBF,
                      "sinkhole synth v6 port bytes 13 BF (got %02x %02x)",
                      sa ? sa[2] : 0, sa ? sa[3] : 0);
                shim_freeaddrinfo(res);
            }
        }
        /* 5c. numeric non-loopback literal -> still synth (no host DNS) */
        {
            uint8_t hints[56];
            memset(hints, 0, sizeof hints);
            *(int32_t *)(hints + 4) = 2;
            *(int32_t *)(hints + 8) = 2;
            void *res = NULL;
            int rc = shim_getaddrinfo("203.0.113.1", "5055", hints, &res);
            CHECK(rc == 0 && res != NULL, "sinkhole getaddrinfo(203.0.113.1 literal) rc=%d", rc);
            if (res) {
                const uint8_t *sa = *(void **)((char *)res + 0x20);
                CHECK(sa && sa[4] == 127 && sa[7] == 1,
                      "sinkhole literal synth addr==127.0.0.1 (got %d.%d.%d.%d)",
                      sa ? sa[4] : -1, sa ? sa[5] : -1, sa ? sa[6] : -1, sa ? sa[7] : -1);
                shim_freeaddrinfo(res);
            }
        }
        /* 5d. localhost passes through to the real resolver unchanged
         * (already proven in section 1; assert loopback result again) */
        {
            uint8_t hints[56];
            memset(hints, 0, sizeof hints);
            *(int32_t *)(hints + 4) = 2;
            *(int32_t *)(hints + 8) = 2;
            void *res = NULL;
            int rc = shim_getaddrinfo("localhost", NULL, hints, &res);
            CHECK(rc == 0 && res != NULL, "sinkhole getaddrinfo(localhost passthrough) rc=%d", rc);
            if (res) {
                const uint8_t *sa = *(void **)((char *)res + 0x20);
                char ip[64] = {0};
                if (sa && sa[0] == 2) inet_ntop(AF_INET, sa + 4, ip, sizeof ip);
                CHECK(sa && sa[0] == 2 && !strcmp(ip, "127.0.0.1"),
                      "sinkhole localhost passthrough -> %s", ip);
                shim_freeaddrinfo(res);
            }
        }
        /* 5e. connect() to TEST-NET 203.0.113.1:5055 refused ENETUNREACH */
        {
            int g = shim_socket(2, 1 /*SOCK_STREAM*/, 6 /*IPPROTO_TCP*/);
            CHECK(g >= 0, "sinkhole guest socket(TCP) fd=%d (log line in stderr)", g);
            uint8_t sa[16];
            linux_in(sa, "203.0.113.1", 5055);
            struct timeval t0, t1;
            gettimeofday(&t0, NULL);
            errno = 0;
            int rc = shim_connect(g, sa, sizeof sa);
            gettimeofday(&t1, NULL);
            double el = (t1.tv_sec - t0.tv_sec) + (t1.tv_usec - t0.tv_usec) / 1e6;
            CHECK(rc == -1 && errno == 101,
                  "sinkhole connect(203.0.113.1:5055): rc=%d errno=%d (want -1/101 ENETUNREACH-linux)", rc, errno);
            CHECK(el < 2.0, "sinkhole connect(TEST-NET) instant, never dialed (%.3fs)", el);
            if (g >= 0) close(g);
        }
        /* 5f. sendto() to TEST-NET refused the same way */
        {
            int g = shim_socket(2, 2 /*SOCK_DGRAM*/, 17 /*IPPROTO_UDP*/);
            CHECK(g >= 0, "sinkhole guest socket(UDP) fd=%d", g);
            uint8_t sa[16];
            linux_in(sa, "203.0.113.1", 5055);
            errno = 0;
            ssize_t n = shim_sendto(g, "x", 1, 0, sa, sizeof sa);
            CHECK(n == -1 && errno == 101,
                  "sinkhole sendto(203.0.113.1:5055): rc=%zd errno=%d (want -1/101)", n, errno);
            if (g >= 0) close(g);
        }
        /* 5g. loopback connect still works in sinkhole mode */
        {
            int peer = socket(AF_INET, SOCK_DGRAM, 0);
            struct sockaddr_in pin;
            memset(&pin, 0, sizeof pin);
            pin.sin_family = AF_INET;
            inet_pton(AF_INET, "127.0.0.1", &pin.sin_addr);
            pin.sin_port = 0;
            CHECK(bind(peer, (struct sockaddr *)&pin, sizeof pin) == 0, "sinkhole udp peer bind");
            uint16_t pport = host_listener_port(peer);
            int g = shim_socket(2, 2 /*SOCK_DGRAM*/, 17);
            uint8_t sa[16];
            linux_in(sa, "127.0.0.1", pport);
            CHECK(g >= 0 && shim_connect(g, sa, sizeof sa) == 0,
                  "sinkhole connect(loopback:%u) still works", pport);
            if (g >= 0) close(g);
            close(peer);
        }
    } else {
        printf("ok: PB_NET_SINKHOLE off - sinkhole section skipped (existing suite above is the control)\n");
    }

    if (failures) {
        printf("NATIVE-NET FAIL: %d check(s) failed\n", failures);
        return 1;
    }
    printf("NATIVE-NET PASS: getaddrinfo(localhost+numeric+NULL), UDP echo, TCP echo, "
           "select, ioctl(FIONREAD), setsockopt/getsockopt/getpeername translation, "
           "EAGAIN errno 35->11 — all loopback, no external network\n");
    return 0;
}
#!/usr/bin/env python3
"""Run a command in its own network namespace that has only loopback, and relay
127.0.0.1:<host_port> on the host to 127.0.0.1:<inner_port> inside it.

usage: fence.py <host_port> <inner_port> [--outside '<command>']... -- <command...>

The relay's listening socket is made before the namespace switch, so it stays
on the host; every socket made after the switch, the command's included, lives
in the new namespace. No root: a user namespace maps only our own uid and gid.
Each --outside command (split on spaces) starts before the switch, so it stays
in the host's network namespace, and shares the run's life.
Exits when any command exits; SIGTERM stops them all first.
"""
import asyncio
import fcntl
import os
import signal
import socket
import struct
import subprocess
import sys

SIOCSIFFLAGS = 0x8914
IFF_UP, IFF_LOOPBACK, IFF_RUNNING = 0x1, 0x8, 0x40


def enter_fence():
    uid, gid = os.getuid(), os.getgid()
    os.unshare(os.CLONE_NEWUSER | os.CLONE_NEWNET)
    for name, text in (("setgroups", "deny"), ("uid_map", f"{uid} {uid} 1"), ("gid_map", f"{gid} {gid} 1")):
        with open(f"/proc/self/{name}", "w") as f:
            f.write(text)
    with socket.socket(socket.AF_INET, socket.SOCK_DGRAM) as s:
        fcntl.ioctl(s, SIOCSIFFLAGS, struct.pack("16sh", b"lo", IFF_UP | IFF_LOOPBACK | IFF_RUNNING))


async def pipe(reader, writer):
    try:
        while data := await reader.read(65536):
            writer.write(data)
            await writer.drain()
        if writer.can_write_eof():
            writer.write_eof()
    except OSError:
        pass


async def serve(listener, inner_port, procs):
    async def handle(client_r, client_w):
        try:
            inner_r, inner_w = await asyncio.open_connection("127.0.0.1", inner_port)
        except OSError:
            client_w.close()
            return
        await asyncio.gather(pipe(client_r, inner_w), pipe(inner_r, client_w))
        client_w.close()
        inner_w.close()

    stop = asyncio.Event()
    asyncio.get_running_loop().add_signal_handler(signal.SIGTERM, stop.set)
    relay = await asyncio.start_server(handle, sock=listener)
    while not stop.is_set() and all(p.poll() is None for p in procs):
        try:
            await asyncio.wait_for(stop.wait(), 1)
        except TimeoutError:
            pass
    relay.close()
    for p in procs:
        if p.poll() is None:
            p.terminate()
    for p in procs:
        try:
            p.wait(20)
        except subprocess.TimeoutExpired:
            p.kill()
    return procs[-1].wait()


def main():
    host_port, inner_port = int(sys.argv[1]), int(sys.argv[2])
    split = sys.argv.index("--")
    opts = sys.argv[3:split]
    if len(opts) % 2 or set(opts[::2]) - {"--outside"}:
        sys.exit(__doc__)
    outside = [c.split() for c in opts[1::2]]
    listener = socket.create_server(("127.0.0.1", host_port))
    procs = [subprocess.Popen(c) for c in outside]
    enter_fence()
    procs.append(subprocess.Popen(sys.argv[split + 1:]))
    sys.exit(asyncio.run(serve(listener, inner_port, procs)))


if __name__ == "__main__":
    main()

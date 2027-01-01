import os, sys, termios, time, select

port = "/dev/cu.usbmodem5D640858041"
seconds = float(sys.argv[1]) if len(sys.argv) > 1 else 25.0
outfile = sys.argv[2] if len(sys.argv) > 2 else "/tmp/bms_capture.txt"

fd = os.open(port, os.O_RDWR | os.O_NOCTTY | os.O_NONBLOCK)
attrs = termios.tcgetattr(fd)
attrs[0] = 0
attrs[1] = 0
attrs[2] = termios.CS8 | termios.CREAD | termios.CLOCAL
attrs[3] = 0
# 0.5.16 起固件串口默认 921600（115200 会被全量原始帧打满，导致命令无响应）
attrs[4] = 921600
attrs[5] = 921600
attrs[6][termios.VMIN] = 0
attrs[6][termios.VTIME] = 0
termios.tcsetattr(fd, termios.TCSANOW, attrs)
termios.tcflush(fd, termios.TCIOFLUSH)

start = time.time()
out = open(outfile, "w")
pend = b""
while time.time() - start < seconds:
    r, _, _ = select.select([fd], [], [], 0.2)
    if not r:
        continue
    try:
        chunk = os.read(fd, 16384)
    except BlockingIOError:
        continue
    if not chunk:
        continue
    pend += chunk
    while b"\n" in pend:
        line, pend = pend.split(b"\n", 1)
        t = time.time() - start
        out.write("%.3f %s\n" % (t, line.decode("utf-8", "replace").rstrip("\r")))
out.flush()
# 收尾发一次 can 命令拿统计
os.write(fd, b"can\r")
time.sleep(0.6)
try:
    r, _, _ = select.select([fd], [], [], 1.0)
    if r:
        tail = os.read(fd, 4096)
        out.write(tail.decode("utf-8", "replace"))
except OSError:
    pass
out.close()
os.close(fd)
print("saved", outfile)

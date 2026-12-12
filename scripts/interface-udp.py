import json
import socket
import sys


# Darwin <netinet/in.h>. Some macOS Python builds omit the symbolic constant.
IP_BOUND_IF = getattr(socket, "IP_BOUND_IF", 25)
device = sys.argv[1]

for line in sys.stdin.buffer:
    cue = json.loads(line)
    try:
        # Resolve the adapter for each cue so unplug/replug needs no restart.
        with socket.socket(socket.AF_INET, socket.SOCK_DGRAM) as sender:
            sender.setsockopt(socket.IPPROTO_IP, IP_BOUND_IF, socket.if_nametoindex(device))
            sender.sendto(cue["payload"].encode("utf-8"), (cue["host"], cue["port"]))
        print("ok")
    except OSError as error:
        print(str(error))

#!/bin/sh
# Run inside each container. cgroup v2 reports swap separately from memory.
set -eu
case "$1" in
    db)   memory=288 swap=64 quarters=3 ;;
    node) memory=704 swap=192 quarters=5 ;;
    *) exit 2 ;;
esac
cd /sys/fs/cgroup
read -r ram <memory.max
read -r extra <memory.swap.max
read -r quota period <cpu.max
if [ "$ram" != "$((memory * 1048576))" ] || [ "$extra" != "$((swap * 1048576))" ] ||
   [ "$quota" = max ] || [ "$((4 * quota))" != "$((quarters * period))" ]; then
    echo "Unexpected $1 memory, swap or CPU limits" >&2
    exit 1
fi

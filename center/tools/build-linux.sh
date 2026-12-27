#!/bin/sh
set -eu
cd "$(dirname "$0")/.."
export CGO_ENABLED=0 GOOS=linux GOARCH=amd64
out="dist/linux-amd64"
mkdir -p "$out"
for tool in islet islet-import link-node link-volumes nas-local
do
    go build -mod=readonly -trimpath -buildvcs=false -ldflags="-s -w" -o "$out/$tool" "./cmd/$tool"
done
cp LICENSE THIRD_PARTY_NOTICES.txt ../NOTICE.md "$out/"

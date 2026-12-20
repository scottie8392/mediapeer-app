# Third-party notices

MediaPeer's own code is free software under the GNU AGPL, version 3 ([LICENSE](LICENSE)). The Docker image `ghcr.io/scottie8392/mediapeer` and the page also carry other people's software, each under its own license. The image holds this file in `/app/THIRD_PARTY_NOTICES.md`, next to `/app/LICENSE`.

## TRaSH Guides custom formats

`src/trash/` holds custom formats from the [TRaSH Guides](https://github.com/TRaSH-Guides/Guides) (`docs/json/<app>/cf/`), unchanged but for formatting, at the commit named in `src/trash/SOURCE.md`. They are used under the MIT license, copied in full in that file. Copyright (c) 2021 TRaSH.

## Tailscale 1.106.5

The image holds the `tailscale` and `tailscaled` programs, unchanged, in `/usr/local/bin`. They come from Tailscale's official static build for `linux/amd64`, version 1.106.5, checked against the checksum Tailscale publishes. Their source is at <https://github.com/tailscale/tailscale/tree/v1.106.5>, under the BSD 3-Clause license below.

The programs are built from Go packages that have their own licenses, such as BSD, MIT, and Apache-2.0. Tailscale lists each package with a link to its license in [licenses/tailscale.md](https://github.com/tailscale/tailscale/blob/v1.106.5/licenses/tailscale.md) at that version.

```
BSD 3-Clause License

Copyright (c) 2020 Tailscale Inc & contributors.

Redistribution and use in source and binary forms, with or without
modification, are permitted provided that the following conditions are met:

1. Redistributions of source code must retain the above copyright notice, this
   list of conditions and the following disclaimer.

2. Redistributions in binary form must reproduce the above copyright notice,
   this list of conditions and the following disclaimer in the documentation
   and/or other materials provided with the distribution.

3. Neither the name of the copyright holder nor the names of its
   contributors may be used to endorse or promote products derived from
   this software without specific prior written permission.

THIS SOFTWARE IS PROVIDED BY THE COPYRIGHT HOLDERS AND CONTRIBUTORS "AS IS"
AND ANY EXPRESS OR IMPLIED WARRANTIES, INCLUDING, BUT NOT LIMITED TO, THE
IMPLIED WARRANTIES OF MERCHANTABILITY AND FITNESS FOR A PARTICULAR PURPOSE ARE
DISCLAIMED. IN NO EVENT SHALL THE COPYRIGHT HOLDER OR CONTRIBUTORS BE LIABLE
FOR ANY DIRECT, INDIRECT, INCIDENTAL, SPECIAL, EXEMPLARY, OR CONSEQUENTIAL
DAMAGES (INCLUDING, BUT NOT LIMITED TO, PROCUREMENT OF SUBSTITUTE GOODS OR
SERVICES; LOSS OF USE, DATA, OR PROFITS; OR BUSINESS INTERRUPTION) HOWEVER
CAUSED AND ON ANY THEORY OF LIABILITY, WHETHER IN CONTRACT, STRICT LIABILITY,
OR TORT (INCLUDING NEGLIGENCE OR OTHERWISE) ARISING IN ANY WAY OUT OF THE USE
OF THIS SOFTWARE, EVEN IF ADVISED OF THE POSSIBILITY OF SUCH DAMAGE.
```

## Sora font

The page uses the Sora typeface, in `web/fonts` (`/app/web/fonts` in the image), under the SIL Open Font License, version 1.1. The license text is [web/fonts/OFL.txt](web/fonts/OFL.txt).

## Node.js, Alpine Linux, and su-exec

The image is built on `node:22-alpine`, the official Node.js image on Alpine Linux, and adds Alpine's `ca-certificates` and `su-exec` packages. Node.js (MIT), su-exec (MIT), and the Alpine packages carry their own licenses, which come with the base image and with each package. Alpine records each installed package's license in `/lib/apk/db/installed`.

import { bridge } from "./guest.ts";

// The base digest fixes the apt trust roots. Debian authenticates the package indexes and hashes.
export const containerfile = (arm: boolean, host = false) => String.raw`
FROM docker.io/library/debian@sha256:${arm ? "65d15c0ac2dd6639a130a05ffaf36b9d60697ef8d07125d79aecaaa9871bc97b" : "ab3b3c8c5159eebfca4376430132d53c4d425f869c765ecbe47177a030da575d"}
RUN apt-get -o Acquire::Retries=3 update && DEBIAN_FRONTEND=noninteractive apt-get -o Acquire::Retries=3 install -y --no-install-recommends \
  ${host ? "qemu-utils" : arm ? "qemu-system-arm" : "qemu-system-x86 seabios"} linux-image-cloud-${arm ? "arm64" : "amd64"} e2fsprogs initramfs-tools systemd-sysv dbus-x11 \
  xserver-xorg-core xserver-xorg-video-dummy x11-xserver-utils xauth xclip xdotool xfce4 xfce4-terminal mousepad \
  pulseaudio pulseaudio-utils python3-xlib python3-gi gir1.2-gstreamer-1.0 gstreamer1.0-plugins-good \
  fonts-dejavu-core adwaita-icon-theme ca-certificates nodejs python3-tk && rm -rf /var/lib/apt/lists/*
`;

export const prepareDisk = String.raw`set -euo pipefail
useradd -m -s /bin/bash tester
mkdir -p /home/tester/Desktop /home/tester/.config/xfce4/xfconf/xfce-perchannel-xml
cp /etc/xdg/xfce4/panel/default.xml /home/tester/.config/xfce4/xfconf/xfce-perchannel-xml/xfce4-panel.xml
chown -R tester:tester /home/tester
cat >/etc/X11/xorg.conf <<'XORG'
Section "ServerFlags"
  Option "AutoAddDevices" "off"
  Option "DontVTSwitch" "true"
EndSection
Section "Device"
  Identifier "Desktop"
  Driver "dummy"
  VideoRam 196608
EndSection
Section "Monitor"
  Identifier "Display"
  HorizSync 5-250
  VertRefresh 20-120
EndSection
Section "Screen"
  Identifier "Screen"
  Device "Desktop"
  Monitor "Display"
  DefaultDepth 24
  SubSection "Display"
    Depth 24
    Modes "1280x720"
    Virtual 3840 2160
  EndSubSection
EndSection
XORG
cat >/usr/local/bin/desktop.py <<'PYTHON'
${bridge}
PYTHON
cat >/usr/local/bin/session <<'SESSION'
#!/bin/sh
set -e
pulseaudio --start --exit-idle-time=-1
pactl load-module module-null-sink sink_name=desktop rate=48000
pactl set-default-sink desktop
xfce4-session &
exec python3 /usr/local/bin/desktop.py
SESSION
cat >/usr/local/sbin/start-desktop <<'START'
#!/bin/sh
set -eu
export DISPLAY=:0 XDG_RUNTIME_DIR=/run/tester
install -o tester -g tester -m 700 -d "$XDG_RUNTIME_DIR"
Xorg :0 -noreset -nolisten tcp &
until xrandr --query >/dev/null 2>&1 && test -e /dev/vport0p1; do sleep 0.1; done
chown tester /dev/vport0p1
runuser -u tester -- env XDG_RUNTIME_DIR=/run/tester dbus-run-session -- /usr/local/bin/session
systemctl poweroff
START
chmod +x /usr/local/bin/session /usr/local/sbin/start-desktop
cat >/etc/systemd/system/desktop.service <<'UNIT'
[Unit]
After=systemd-udev-trigger.service dbus.service
[Service]
ExecStart=/usr/local/sbin/start-desktop
StandardOutput=journal+console
StandardError=journal+console
UNIT
ln -s ../desktop.service /etc/systemd/system/multi-user.target.wants/desktop.service
echo virtio_console >/etc/modules-load.d/desktop.conf
cp /boot/vmlinuz-* /out/kernel
cp /boot/initrd.img-* /out/initrd
mkdir -p /tmp/root/{dev,proc,sys,run,tmp,root}
chmod 1777 /tmp/root/tmp
extra=
if [ -e /lib64 ]; then extra=lib64; fi
tar -C / --exclude=etc/resolv.conf --exclude=etc/hostname --exclude=etc/hosts --exclude=etc/machine-id --exclude=var/lib/dbus/machine-id --exclude=var/log --exclude=var/cache --exclude=boot -cf - bin etc home lib $extra opt sbin usr var | tar -C /tmp/root -xf -
echo winograd >/tmp/root/etc/hostname
echo '127.0.0.1 localhost winograd' >/tmp/root/etc/hosts
touch /tmp/root/etc/machine-id
mkdir -p /tmp/root/var/{log,cache}
mke2fs -q -F -t ext4 -m 1 -d /tmp/root /out/base.raw 8G
`;

FROM docker.io/library/rust:1-bookworm

RUN apt-get update && apt-get install -y --no-install-recommends \
      nodejs npm \
      libwebkit2gtk-4.1-dev libgtk-3-dev libayatana-appindicator3-dev librsvg2-dev \
      libdbus-1-dev libssl-dev libxdo-dev build-essential pkg-config file \
      dbus dbus-x11 gnome-keyring libsecret-1-0 \
      xdg-utils adwaita-icon-theme fonts-dejavu-core libgl1-mesa-dri \
    && rm -rf /var/lib/apt/lists/*

COPY container/entrypoint.sh /usr/local/bin/entrypoint.sh
RUN chmod +x /usr/local/bin/entrypoint.sh

WORKDIR /work
ENV CARGO_TARGET_DIR=/cache/target \
    WEBKIT_DISABLE_COMPOSITING_MODE=1
ENTRYPOINT ["/usr/local/bin/entrypoint.sh"]
CMD ["bash"]

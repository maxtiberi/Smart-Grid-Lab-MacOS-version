# GoBGP (gobgpd + gobgp) già compilato da build-image.sh: raccoglie la topologia via BGP-LS e la espone a Pola.
FROM debian:bookworm-slim
RUN apt-get update \
 && apt-get install -y --no-install-recommends ca-certificates iproute2 iputils-ping net-tools tcpdump procps \
 && rm -rf /var/lib/apt/lists/*
COPY gobgpd gobgp run.sh /usr/local/bin/
ENTRYPOINT ["/usr/local/bin/run.sh"]
CMD ["-f", "/gobgpd.yaml", "--api-hosts", "0.0.0.0:50051"]

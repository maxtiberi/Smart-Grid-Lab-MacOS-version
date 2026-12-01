# Immagine runtime di Pola (debug: shell e strumenti di rete) con i binari già compilati da build-image.sh.
# Non si usa il Dockerfile del progetto Pola perché richiede l'immagine golang di Docker Hub (limite di pull anonimi).
FROM debian:bookworm-slim
RUN apt-get update \
 && apt-get install -y --no-install-recommends ca-certificates iproute2 iputils-ping net-tools tcpdump procps \
 && rm -rf /var/lib/apt/lists/*
COPY polad pola pce-bridge run.sh /usr/local/bin/
RUN mkdir -p /var/log/pola /pola
WORKDIR /pola
ENTRYPOINT ["/usr/local/bin/run.sh"]
CMD ["-f", "polad.yaml"]

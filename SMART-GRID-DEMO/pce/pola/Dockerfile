# Immagine runtime di Pola (debug: shell e strumenti di rete) con i binari già compilati da build-image.sh.
# Non si usa il Dockerfile del progetto Pola perché richiede l'immagine golang di Docker Hub (limite di pull anonimi).
FROM debian:bookworm-slim
RUN apt-get update \
 && apt-get install -y --no-install-recommends ca-certificates iproute2 iputils-ping net-tools tcpdump \
 && rm -rf /var/lib/apt/lists/*
COPY polad pola /usr/local/bin/
RUN mkdir -p /var/log/pola /pola
WORKDIR /pola
ENTRYPOINT ["polad"]
CMD ["-f", "polad.yaml"]

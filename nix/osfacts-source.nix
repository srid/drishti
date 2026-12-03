# The osfacts revision kolu pins. One definition, because both the overlay's
# `osfacts`/`osfacts-client` and the exported NixOS module must point at the
# same source — the agent and the helper are one revision by construction.
(import ((import ../npins).kolu + "/npins")).osfacts

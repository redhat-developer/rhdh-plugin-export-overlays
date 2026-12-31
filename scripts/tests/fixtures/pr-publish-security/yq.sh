#!/bin/sh
# Match the scope-plugin image to metadata, then treat it as frontend so the
# instrumenter reaches Podman and the path/ONBUILD checks. Other fields are empty.
case "$*" in
  *packageName*) printf '%s\n' '@scope/plugin' ;;
  *role*) printf '%s\n' 'frontend-plugin' ;;
  *) printf '\n' ;;
esac

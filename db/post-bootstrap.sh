#!/bin/sh
set -e
psql "$1" -v ON_ERROR_STOP=1 -c "CREATE DATABASE clms"

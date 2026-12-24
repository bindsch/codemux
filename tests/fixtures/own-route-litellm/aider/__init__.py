"""A stand-in for the parts of Aider 0.86.2 that resources/own-route-litellm.py
calls: the argument parser with its configuration files and AIDER_*
variables, the `.env` search, and the model objects. The rules were read
from aider/main.py, aider/args.py and configargparse 1.7.1 on 2026-12-24:
every default configuration file is read, then the --config file; a
variable outranks a file, and the command line outranks both."""

"""Entry point codemux uses for an aider run that must not load project configuration.

Aider reads .aider.conf.yml, .env, .aider.model.settings.yml and
.aider.model.metadata.json from the home directory, the git root and the
working directory, and has no option that stops the search
(aider/main.py: main, generate_search_path_list). This entry point runs
aider's own main() with two of its module functions replaced:

- get_parser receives an empty list of default configuration files, so
  only the file named with --config is read;
- generate_search_path_list returns only the file named on the command
  line, so the .env, model settings and model metadata searches read no
  file from the home directory, the git root or the working directory.

The first argument is the path of the interpreter in aider's virtual
environment, or an empty string. A launcher that resolves the
interpreter's links starts the base interpreter, which does not see the
environment. In that case this file starts itself again through the
given path, once.

It checks that aider.main still has the shape these replacements rely on
and exits 70 when it does not, before aider reads anything.
"""

import inspect
import os
import sys
from pathlib import Path


def refuse(message):
    sys.stderr.write("codemux aider entry point: " + message + "\n")
    sys.exit(70)


if len(sys.argv) < 2:
    refuse("the environment interpreter argument is missing")
environment_interpreter = sys.argv.pop(1)
if environment_interpreter and sys.prefix == sys.base_prefix:
    # Not in the environment: start again through the environment's own path.
    os.execv(environment_interpreter, [environment_interpreter, sys.argv[0], ""] + sys.argv[1:])

try:
    import aider.main as aider_main
except Exception as error:  # the interpreter does not hold aider
    refuse("cannot import aider.main: %s" % (error,))

EXPECTED = {
    "get_parser": ["default_config_files", "git_root"],
    "generate_search_path_list": ["default_file", "git_root", "command_line_file"],
}
USERS = {
    "get_parser": ["main"],
    "generate_search_path_list": ["register_models", "load_dotenv_files", "register_litellm_models"],
}

for name, parameters in EXPECTED.items():
    function = getattr(aider_main, name, None)
    if not callable(function) or list(inspect.signature(function).parameters) != parameters:
        refuse("aider.main.%s does not have the audited signature; this aider version is not supported" % name)
    for user in USERS[name]:
        caller = getattr(aider_main, user, None)
        if not callable(caller) or name not in caller.__code__.co_names:
            refuse("aider.main.%s no longer calls %s; this aider version is not supported" % (user, name))

original_get_parser = aider_main.get_parser


def get_parser(default_config_files, git_root):
    return original_get_parser([], git_root)


def generate_search_path_list(default_file, git_root, command_line_file):
    if not command_line_file:
        return []
    try:
        return [str(Path(command_line_file).resolve())]
    except OSError:
        return []


aider_main.get_parser = get_parser
aider_main.generate_search_path_list = generate_search_path_list

sys.argv[0] = "aider"
sys.exit(aider_main.main())

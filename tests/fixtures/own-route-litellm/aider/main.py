import os
from pathlib import Path
from types import SimpleNamespace

OPTIONS = {
    "model": None, "weak_model": None, "editor_model": None, "editor_edit_format": None, "env_file": ".env", "encoding": "utf-8",
    "model_settings_file": ".aider.model.settings.yml", "openai_api_base": None, "openai_api_version": None, "openai_api_type": None,
    "openai_organization_id": None, "openai_api_key": None, "anthropic_api_key": None, "sonnet": False,
}
LISTS = {"set_env", "api_key", "alias"}


def get_git_root():
    for directory in [Path.cwd(), *Path.cwd().parents]:
        if (directory / ".git").exists():
            return str(directory)
    return None


def _file_values(path):
    values = {}
    try:
        lines = Path(path).read_text().splitlines()
    except OSError:
        return values
    for line in lines:
        name, separator, value = line.partition(":")
        if separator and name.strip() and not name.startswith("#"):
            values[name.strip().replace("-", "_")] = value.strip()
    return values


class Parser:
    def __init__(self, files):
        self.files = files

    def parse_known_args(self, argv):
        values = dict(OPTIONS, **{name: None for name in LISTS})
        explicit = [argv[at + 1] for at, word in enumerate(argv) if word == "--config"]
        for path in [*self.files, *explicit]:
            for name, value in _file_values(path).items():
                self._set(values, name, value)
        for name in [*OPTIONS, *LISTS]:
            if "AIDER_" + name.upper() in os.environ:
                self._set(values, name, os.environ["AIDER_" + name.upper()])
        for at in range(0, len(argv), 2):
            if argv[at] != "--config":
                self._set(values, argv[at][2:].replace("-", "_"), argv[at + 1])
        return SimpleNamespace(**values), []

    @staticmethod
    def _set(values, name, value):
        if name in LISTS:
            values[name] = (values[name] or []) + [value]
        elif name in OPTIONS:
            values[name] = value == "true" if isinstance(OPTIONS[name], bool) else value


def get_parser(default_config_files, git_root):
    return Parser(default_config_files)


def generate_search_path_list(default_file, git_root, command_line_file):
    files = [Path.home() / default_file]
    if git_root:
        files.append(Path(git_root) / default_file)
    files.append(Path(default_file).resolve())
    if command_line_file:
        files.append(Path(command_line_file).resolve())
    return [str(name) for name in dict.fromkeys(files)]


def load_dotenv_files(git_root, dotenv_fname, encoding="utf-8"):
    loaded = []
    for name in generate_search_path_list(".env", git_root, dotenv_fname):
        try:
            lines = Path(name).read_text(encoding=encoding).splitlines()
        except OSError:
            continue
        for line in lines:
            key, separator, value = line.partition("=")
            if separator and key.strip():
                os.environ[key.strip()] = value.strip()
        loaded.append(name)
    return loaded

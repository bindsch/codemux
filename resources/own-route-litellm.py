"""Names the endpoint litellm would call for a model, without calling it.

codemux runs this file with the interpreter of an installed harness that
uses litellm (Aider, OpenHands), so the answer comes from the harness's own
library at its installed version. It reads one JSON object from stdin and
prints one JSON object.

Every HTTP client litellm uses is replaced before litellm is imported: a
request is recorded by URL and then fails, so nothing leaves the machine.
Each model is asked twice, once as configured and once with a placeholder
base URL. The part the two URLs share at the end is the path litellm adds
to a base URL; the rest of the configured URL is the base the provider
meter forwards to.

For Aider the models come from Aider's own argument parser, run with the
flags of the codemux run and the files and variables Aider loads
(`.aider.conf.yml`, `AIDER_*`, `.env`), so a model or an API base named
there is the one resolved.

No credential is read or printed. Every call passes a placeholder key, and
the output holds model names, provider names and URLs without their query.
"""

import json
import os
import sys
from pathlib import Path
from urllib.parse import urlsplit

PROBE = "http://codemux-probe.invalid/base"
PLACEHOLDER_KEY = "codemux-endpoint-probe"
captured = []


class NoNetwork(OSError):
    pass


def _refuse(request):
    # litellm also fetches its own data files (GET); the model request is a POST.
    if str(request.method).upper() == "POST":
        captured.append((str(request.url), _body_model(request)))
    raise NoNetwork("codemux endpoint probe: no request is sent")


def _body_model(request):
    """The model name the request body states; the probe's own body holds nothing else of note."""
    try:
        raw = getattr(request, "content", None) or getattr(request, "body", None)
        value = json.loads(raw).get("model")
        return value if isinstance(value, str) and value else None
    except Exception:  # noqa: BLE001 - a body that is not a JSON object names no model
        return None


def _block_network():
    import httpx

    def send(self, request, *args, **kwargs):
        _refuse(request)

    async def asend(self, request, *args, **kwargs):
        _refuse(request)

    httpx.Client.send = send
    httpx.AsyncClient.send = asend
    try:
        import requests

        def session_send(self, request, *args, **kwargs):
            _refuse(request)

        requests.Session.send = session_send
    except ImportError:
        pass


def _plain(url):
    parts = urlsplit(url)
    if parts.username or parts.password:
        return None
    return f"{parts.scheme}://{parts.netloc}{parts.path}"


def _called(litellm, model, api_base):
    captured.clear()
    try:
        litellm.completion(
            model=model,
            messages=[{"role": "user", "content": "x"}],
            api_key=PLACEHOLDER_KEY,
            api_base=api_base,
            num_retries=0,
            max_retries=0,
            timeout=5,
        )
    except BaseException:  # noqa: BLE001 - every outcome but a recorded URL is "unknown"
        pass
    return (_plain(captured[-1][0]), captured[-1][1]) if captured else (None, None)


def resolve(litellm, model, api_base):
    entry = {"model": model}
    try:
        entry["provider"] = litellm.get_llm_provider(model=model, api_base=api_base)[1]
    except Exception as error:  # noqa: BLE001
        entry["error"] = f"litellm names no provider for it ({type(error).__name__})"
        return entry
    configured, wire_model = _called(litellm, model, api_base)
    probed, _ = _called(litellm, model, PROBE)
    if configured is None or probed is None or not probed.startswith(PROBE):
        entry["error"] = "litellm builds no request for it from a key alone"
        return entry
    suffix = probed[len(PROBE):]
    if not configured.endswith(suffix):
        entry["error"] = "litellm ignores a base URL for it"
        return entry
    entry["upstream"] = configured[: len(configured) - len(suffix)]
    entry["path"] = suffix
    if wire_model is not None:
        entry["wire_model"] = wire_model
    return entry


class _Quiet:
    """Stands in for Aider's terminal object: the warnings of its argument handling go nowhere."""

    def __getattr__(self, name):
        return lambda *args, **kwargs: None


def aider_arguments(spec, aider_main, git_root, isolated):
    """The arguments of the run as Aider's own parser reads them (aider/main.py, main).

    Aider reads `.aider.conf.yml` from the working directory, the git root
    and the home directory even when the command names a file with
    --config, then the `.env` files, then its arguments again so that an
    AIDER_* variable of a `.env` file counts. The command line here holds
    the flags of the run that decide a model or an endpoint.
    """
    argv = ["--config", spec["config_file"]] if spec.get("config_file") else []
    argv += ["--env-file", os.devnull, "--model-settings-file", spec["settings_file"]]
    if spec.get("model"):
        argv += ["--model", spec["model"]]
    files = []
    if not isolated:
        conf = Path(".aider.conf.yml")
        try:
            files.append(conf.resolve())
        except OSError:
            pass
        if git_root and Path(git_root) / conf not in files:
            files.append(Path(git_root) / conf)
        files.append(Path.home() / conf)
        files.reverse()
    parser = aider_main.get_parser([str(name) for name in files], git_root)
    args, _ = parser.parse_known_args(argv)
    if not isolated:
        aider_main.load_dotenv_files(git_root, args.env_file, args.encoding)
        args, _ = parser.parse_known_args(argv)
    return args


def _names_key(name):
    return any(word in name.upper() for word in ("KEY", "TOKEN", "SECRET", "PASSWORD", "CREDENTIAL"))


def aider_environment(args):
    """What Aider's main() puts in its environment from its arguments, before it picks a model.

    A key an argument carries is replaced by the placeholder: only its
    presence decides a default model, and no key is copied here.
    """
    for setting in args.set_env or []:
        name, value = setting.split("=", 1)
        os.environ.update({name.strip(): PLACEHOLDER_KEY if _names_key(name) else value.strip()})
    for setting in args.api_key or []:
        provider, _ = setting.split("=", 1)
        os.environ.update({f"{provider.strip().upper()}_API_KEY": PLACEHOLDER_KEY})
    if args.anthropic_api_key:
        os.environ.update({"ANTHROPIC_API_KEY": PLACEHOLDER_KEY})
    if args.openai_api_key:
        os.environ.update({"OPENAI_API_KEY": PLACEHOLDER_KEY})
    for option, name in (("openai_api_base", "OPENAI_API_BASE"), ("openai_api_version", "OPENAI_API_VERSION"),
                         ("openai_api_type", "OPENAI_API_TYPE"), ("openai_organization_id", "OPENAI_ORGANIZATION")):
        if getattr(args, option, None):
            os.environ.update({name: getattr(args, option)})


def aider_models(spec):
    """The models an Aider run would use, by Aider's own rules."""
    from aider import main as aider_main
    from aider import models, onboarding
    from aider.deprecated import handle_deprecated_model_args

    isolated = spec.get("isolated") is True
    git_root = None if isolated else aider_main.get_git_root()
    args = aider_arguments(spec, aider_main, git_root, isolated)
    aider_environment(args)
    handle_deprecated_model_args(args, _Quiet())
    settings = args.model_settings_file
    files = [settings] if isolated else aider_main.generate_search_path_list(".aider.model.settings.yml", git_root, settings)
    models.register_models(files)
    shared = any(entry.name == "aider/extra_params" for entry in models.MODEL_SETTINGS)
    for definition in args.alias or []:
        alias, target = definition.split(":", 1)
        models.MODEL_ALIASES[alias.strip()] = target.strip()
    name = args.model or onboarding.try_to_select_default_model()
    if not name:
        return [], shared
    main = models.Model(name, weak_model=args.weak_model, editor_model=args.editor_model, editor_edit_format=args.editor_edit_format)
    seen, out = set(), []
    for model in (main, getattr(main, "weak_model", None), getattr(main, "editor_model", None)):
        if model is None or model.name in seen:
            continue
        seen.add(model.name)
        base = (model.extra_params or {}).get("api_base")
        out.append({"model": model.name, "api_base": base if isinstance(base, str) else None})
    return out, shared


def main():
    request = json.load(sys.stdin)
    _block_network()
    result = {}
    wanted = request.get("models", [])
    if "aider" in request:
        wanted, shared = aider_models(request["aider"])
        result["shared_extra_params"] = shared
    import litellm

    litellm.suppress_debug_info = True
    result["entries"] = [resolve(litellm, item["model"], item.get("api_base")) for item in wanted]
    sys.stdout.write("\n" + json.dumps({"codemux_own_route": result}) + "\n")


if __name__ == "__main__":
    main()

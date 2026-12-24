MODEL_SETTINGS = []
MODEL_ALIASES = {}


def register_models(files):
    return files


class Model:
    def __init__(self, model, weak_model=None, editor_model=None, editor_edit_format=None, verbose=False):
        self.name = MODEL_ALIASES.get(model, model)
        self.extra_params = None
        self.weak_model = Model(weak_model) if weak_model else None
        self.editor_model = Model(editor_model) if editor_model else None

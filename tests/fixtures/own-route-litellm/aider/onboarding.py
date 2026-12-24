import os


def try_to_select_default_model():
    for variable, model in (("ANTHROPIC_API_KEY", "anthropic/claude-sonnet-4-5"), ("OPENAI_API_KEY", "gpt-4o")):
        if os.environ.get(variable):
            return model
    return None

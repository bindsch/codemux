def handle_deprecated_model_args(args, io):
    if getattr(args, "sonnet", False):
        io.tool_warning("deprecated")
        if not args.model:
            args.model = "anthropic/claude-3-7-sonnet-20250219"

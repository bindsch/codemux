"""Runs resources/own-route-litellm.py against the stand-in modules beside this file."""
import os
import runpy
import sys

here = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, here)
runpy.run_path(os.path.join(here, "..", "..", "..", "resources", "own-route-litellm.py"), run_name="__main__")

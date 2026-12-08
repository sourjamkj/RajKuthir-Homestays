"""Cron entry (scripts take no arguments): deposit.py --remind."""
import os
import runpy
import sys

sys.argv = ["deposit.py", "--remind"]
runpy.run_path(os.path.join(os.path.dirname(os.path.abspath(__file__)), "deposit.py"), run_name="__main__")

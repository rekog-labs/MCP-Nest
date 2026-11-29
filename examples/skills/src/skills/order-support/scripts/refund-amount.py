#!/usr/bin/env python3
"""Refund amount for an order: full before shipping, minus shipping after."""
import sys

total, shipping, status = float(sys.argv[1]), float(sys.argv[2]), sys.argv[3]
print(f"{total if status != 'delivered' else total - shipping:.2f}")

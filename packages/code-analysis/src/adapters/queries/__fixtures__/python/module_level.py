import os
import os.path as osp
from collections import OrderedDict
from typing import Optional as Opt


def helper(x):
    return x * 2


def calculate(value):
    return helper(value) + 1

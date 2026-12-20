"""Zemax 外部控制框架
通过 ZOS-API 连接已运行的 OpticStudio，提供光学设计全流程控制。
"""

__version__ = "1.0.0"
__author__ = "VOIDIA"

from .connection import ZemaxConnection
from .system import ZemaxSystem
from .lde import LensDataEditor
from .nce import NonSeqEditorManager
from .library import ZemaxLibrary
from .optimization import OptimizationManager
from .analysis import AnalysisManager
from .merit import MeritFunctionManager
from .nce import NonSeqEditorManager
from .tolerance import ToleranceManager
from .batch_raytrace import BatchRayTraceManager
from .mce import MultiConfigManager
from .quick_adjust import QuickAdjustManager
from .catalog import CatalogManager

__all__ = [
    "ZemaxConnection",
    "ZemaxSystem",
    "LensDataEditor",
    "NonSequentialEditor",
    "ZemaxLibrary",
    "OptimizationManager",
    "AnalysisManager",
    "MeritFunctionManager",
    "NonSeqEditorManager",
    "ToleranceManager",
    "BatchRayTraceManager",
    "MultiConfigManager",
    "QuickAdjustManager",
    "CatalogManager",
]

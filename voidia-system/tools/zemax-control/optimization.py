"""优化模块
提供局部优化、全局优化、锤击优化等 ZOS-API 优化功能。
"""

import System
from System import Reflection


class OptimizationError(Exception):
    """优化异常"""
    pass


def _format_none_tool_error(name, tools):
    cur = getattr(tools, "CurrentTool", None)
    if cur is not None:
        try:
            holder = f"（当前占用 CurrentTool={cur.GetType().Name}）"
        except Exception:
            holder = f"（当前占用 CurrentTool={type(cur).__name__}）"
    else:
        holder = ""
    return f"{name} 返回 None{holder}，请先 Close() / close-tool 或 release 后重新 open"


class LocalOptimizer:
    """局部优化器"""

    def __init__(self, system):
        self.system = system
        self.tool = system.tools.OpenLocalOptimization()
        if self.tool is None:
            raise OptimizationError(_format_none_tool_error("OpenLocalOptimization", system.tools))
        self._tool_type = self.tool.GetType()

    @property
    def algorithm(self):
        return self.tool.Algorithm

    @algorithm.setter
    def algorithm(self, value):
        self.tool.Algorithm = value

    @property
    def variables(self):
        return self.tool.Variables

    @property
    def targets(self):
        return self.tool.Targets

    @property
    def initial_merit(self):
        return self.tool.InitialMeritFunction

    @property
    def current_merit(self):
        return self.tool.CurrentMeritFunction

    @property
    def succeeded(self):
        return self.tool.Succeeded

    @property
    def status(self):
        return self.tool.Status

    def run(self, wait=True):
        """
        执行局部优化

        Args:
            wait: 是否等待完成

        Returns:
            优化结果字典
        """
        try:
            if wait:
                self.tool.RunAndWaitForCompletion()
                succeeded = bool(self.tool.Succeeded)
            else:
                self.tool.Run()
                succeeded = bool(self.tool.IsRunning)

            return {
                "success": succeeded,
                "succeeded": bool(self.tool.Succeeded),
                "initial_merit": self.tool.InitialMeritFunction,
                "current_merit": self.tool.CurrentMeritFunction,
                "status": str(self.tool.Status),
                "error_message": str(getattr(self.tool, "ErrorMessage", "") or ""),
                "variables": self.tool.Variables,
                "targets": self.tool.Targets,
            }
        except Exception as e:
            raise OptimizationError(f"优化失败: {e}")

    def cancel(self):
        """取消优化"""
        return self.tool.Cancel()

    def close(self):
        """关闭工具"""
        return self.tool.Close()


class GlobalOptimizer:
    """全局优化器"""

    def __init__(self, system):
        self.system = system
        self.tool = system.tools.OpenGlobalOptimization()
        if self.tool is None:
            raise OptimizationError(_format_none_tool_error("OpenGlobalOptimization", system.tools))
        self._tool_type = self.tool.GetType()

    @property
    def algorithm(self):
        return self.tool.Algorithm

    @algorithm.setter
    def algorithm(self, value):
        self.tool.Algorithm = value

    @property
    def variables(self):
        return self.tool.Variables

    @property
    def targets(self):
        return self.tool.Targets

    @property
    def initial_merit(self):
        return self.tool.InitialMeritFunction

    def _read_current_merit(self):
        val = self.tool.CurrentMeritFunction
        if callable(val):
            # ZOS-API v261 IGlobalOptimization.CurrentMeritFunction(Int32 N) is a method;
            # prefer the unambiguous CurrentMeritFunction01 property when present.
            if hasattr(self.tool, "CurrentMeritFunction01"):
                return self.tool.CurrentMeritFunction01
            return val(1)
        return val

    @property
    def current_merit(self):
        return self._read_current_merit()

    @property
    def succeeded(self):
        return self.tool.Succeeded

    @property
    def status(self):
        return self.tool.Status

    def run(self, wait=True):
        """执行全局优化"""
        try:
            if wait:
                result = self.tool.RunAndWaitForCompletion()
                succeeded = bool(self.tool.Succeeded)
            else:
                result = self.tool.Run()
                succeeded = bool(self.tool.IsRunning)

            return {
                "success": succeeded,
                "succeeded": bool(self.tool.Succeeded),
                "initial_merit": self.tool.InitialMeritFunction,
                "current_merit": self._read_current_merit(),
                "status": str(self.tool.Status),
                "variables": self.tool.Variables,
                "targets": self.tool.Targets,
            }
        except Exception as e:
            raise OptimizationError(f"全局优化失败: {e}")

    def close(self):
        """关闭工具"""
        return self.tool.Close()


class HammerOptimizer:
    """锤击优化器"""

    def __init__(self, system):
        self.system = system
        self.tool = system.tools.OpenHammerOptimization()
        if self.tool is None:
            raise OptimizationError(_format_none_tool_error("OpenHammerOptimization", system.tools))
        self._tool_type = self.tool.GetType()

    @property
    def algorithm(self):
        return self.tool.Algorithm

    @algorithm.setter
    def algorithm(self, value):
        self.tool.Algorithm = value

    @property
    def variables(self):
        return self.tool.Variables

    @property
    def targets(self):
        return self.tool.Targets

    @property
    def initial_merit(self):
        return self.tool.InitialMeritFunction

    @property
    def current_merit(self):
        return self.tool.CurrentMeritFunction

    @property
    def succeeded(self):
        return self.tool.Succeeded

    @property
    def status(self):
        return self.tool.Status

    def run(self, wait=True):
        """执行锤击优化"""
        try:
            if wait:
                result = self.tool.RunAndWaitForCompletion()
            else:
                result = self.tool.Run()

            return {
                "success": result,
                "succeeded": self.tool.Succeeded,
                "initial_merit": self.tool.InitialMeritFunction,
                "current_merit": self.tool.CurrentMeritFunction,
                "status": self.tool.Status,
                "variables": self.tool.Variables,
                "targets": self.tool.Targets,
            }
        except Exception as e:
            raise OptimizationError(f"锤击优化失败: {e}")

    def close(self):
        """关闭工具"""
        return self.tool.Close()


class OptimizationManager:
    """优化管理器"""

    def __init__(self, system):
        self.system = system

    def get_local_optimizer(self):
        """获取局部优化器"""
        return LocalOptimizer(self.system)

    def get_global_optimizer(self):
        """获取全局优化器"""
        return GlobalOptimizer(self.system)

    def get_hammer_optimizer(self):
        """获取锤击优化器"""
        return HammerOptimizer(self.system)

    def quick_local_optimize(self):
        """
        快速局部优化

        Returns:
            优化结果
        """
        optimizer = self.get_local_optimizer()
        try:
            return optimizer.run()
        finally:
            optimizer.close()

    def quick_global_optimize(self):
        """
        快速全局优化

        Returns:
            优化结果
        """
        optimizer = self.get_global_optimizer()
        try:
            return optimizer.run()
        finally:
            optimizer.close()

    def quick_hammer_optimize(self):
        """
        快速锤击优化

        Returns:
            优化结果
        """
        optimizer = self.get_hammer_optimizer()
        try:
            return optimizer.run()
        finally:
            optimizer.close()

"""优化模块
提供局部优化、全局优化、锤击优化等 ZOS-API 优化功能。
"""

import System
from System import Reflection


class OptimizationError(Exception):
    """优化异常"""
    pass


class LocalOptimizer:
    """局部优化器"""

    def __init__(self, system):
        self.system = system
        self.tool = system.tools.OpenLocalOptimization()
        self._tool_type = self.tool.GetType()

    @property
    def algorithm(self):
        return self.tool.Algorithm

    @algorithm.setter
    def algorithm(self, value):
        self.tool.Algorithm = value

    @property
    def cycles(self):
        return self.tool.Cycles

    @cycles.setter
    def cycles(self, value):
        self.tool.Cycles = value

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
        执行优化

        Args:
            wait: 是否等待完成

        Returns:
            优化结果字典
        """
        try:
            self.tool.Run()
            if wait:
                # ILocalOptimization 无 RunAndWaitForCompletion，轮询 IsRunning
                import time
                for _ in range(300):  # 最多等 300 秒
                    if not self.tool.IsRunning:
                        break
                    time.sleep(1)

            return {
                "success": True,
                "succeeded": self.tool.Succeeded,
                "initial_merit": self.tool.InitialMeritFunction,
                "current_merit": self.tool.CurrentMeritFunction,
                "status": self.tool.Status,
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
        self._tool_type = self.tool.GetType()

    @property
    def algorithm(self):
        return self.tool.Algorithm

    @algorithm.setter
    def algorithm(self, value):
        self.tool.Algorithm = value

    @property
    def cycles(self):
        return self.tool.Cycles

    @cycles.setter
    def cycles(self, value):
        self.tool.Cycles = value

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
        """执行全局优化"""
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
            raise OptimizationError(f"全局优化失败: {e}")

    def close(self):
        """关闭工具"""
        return self.tool.Close()


class HammerOptimizer:
    """锤击优化器"""

    def __init__(self, system):
        self.system = system
        self.tool = system.tools.OpenHammerOptimization()
        self._tool_type = self.tool.GetType()

    @property
    def algorithm(self):
        return self.tool.Algorithm

    @algorithm.setter
    def algorithm(self, value):
        self.tool.Algorithm = value

    @property
    def cycles(self):
        return self.tool.Cycles

    @cycles.setter
    def cycles(self, value):
        self.tool.Cycles = value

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

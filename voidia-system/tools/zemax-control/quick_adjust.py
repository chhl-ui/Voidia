"""快速调整
封装 Quick Adjust 工具。
"""


class QuickAdjustError(Exception):
    """快速调整异常"""
    pass


class QuickAdjustTool:
    """快速调整工具"""

    def __init__(self, system):
        self.system = system
        self.tool = system.tools.OpenQuickAdjust()
        if self.tool is None:
            cur = getattr(system.tools, "CurrentTool", None)
            holder = f"（当前占用 CurrentTool={cur.GetType().Name if cur is not None else 'None'}）" if cur is not None else ""
            raise QuickAdjustError(f"OpenQuickAdjust 返回 None{holder}，请先 Close() / close-tool 或 release 后重试")
        self._tool_type = self.tool.GetType()

    @property
    def is_running(self):
        return self.tool.IsRunning

    @property
    def status(self):
        return self.tool.Status

    def set_variable(self, surface_num, parameter, value):
        raise QuickAdjustError(
            "ZOS-API IQuickAdjust 无 SetVariable()；请直接设置 tool.AdjustSurface / tool.SurfaceParameter / tool.Criterion / tool.EvaluateSurface"
        )

    def get_variable(self, surface_num, parameter):
        raise QuickAdjustError(
            "ZOS-API IQuickAdjust 无 GetVariable()；请直接读取 tool.AdjustSurface / tool.SurfaceParameter / tool.Criterion / tool.EvaluateSurface"
        )

    def run(self, wait=True):
        """
        执行调整

        Args:
            wait: 是否等待完成

        Returns:
            是否成功
        """
        try:
            if wait:
                return self.tool.RunAndWaitForCompletion()
            return self.tool.Run()
        except Exception as e:
            raise QuickAdjustError(f"调整失败: {e}")

    def cancel(self):
        """取消"""
        return self.tool.Cancel()

    def close(self):
        """关闭工具"""
        return self.tool.Close()


class QuickAdjustManager:
    """快速调整管理器"""

    def __init__(self, system):
        self.system = system

    def get_tool(self):
        """获取工具"""
        return QuickAdjustTool(self.system)

    def quick_adjust(self, surface_num, parameter, value):
        """快速调整"""
        tool = self.get_tool()
        try:
            tool.set_variable(surface_num, parameter, value)
            return tool.run()
        finally:
            tool.close()

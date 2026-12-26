"""公差分析
封装 Tolerancing 工具。
"""


class ToleranceError(Exception):
    """公差分析异常"""
    pass


class ToleranceAnalyzer:
    """公差分析器"""

    def __init__(self, system):
        self.system = system
        self.tool = system.tools.OpenTolerancing()
        if self.tool is None:
            cur = getattr(system.tools, "CurrentTool", None)
            holder = f"（当前占用 CurrentTool={cur.GetType().Name if cur is not None else 'None'}）" if cur is not None else ""
            raise ToleranceError(f"OpenTolerancing 返回 None{holder}，请先 Close() / close-tool 或 release 后重试")
        self._tool_type = self.tool.GetType()

    @property
    def is_running(self):
        return self.tool.IsRunning

    @property
    def status(self):
        return self.tool.Status

    @property
    def progress(self):
        return self.tool.Progress

    def set_tolerance(self, surface_num, tolerance_type, value):
        raise ToleranceError(
            "ZOS-API IToleranceDataEditor 无 set_tolerance()；请直接调用 system.tde.InsertNewOperandAt/GetOperandAt 设置公差"
        )

    def run_analysis(self, wait=True):
        """
        执行公差分析

        Args:
            wait: 是否等待完成

        Returns:
            分析结果
        """
        try:
            if wait:
                result = self.tool.RunAndWaitForCompletion()
            else:
                result = self.tool.Run()

            return {
                "success": result,
                "status": self.tool.Status,
                "progress": self.tool.Progress,
            }
        except Exception as e:
            raise ToleranceError(f"公差分析失败: {e}")

    def cancel(self):
        """取消分析"""
        return self.tool.Cancel()

    def close(self):
        """关闭工具"""
        return self.tool.Close()


class ToleranceManager:
    """公差管理器"""

    def __init__(self, system):
        self.system = system

    def get_analyzer(self):
        """获取公差分析器"""
        return ToleranceAnalyzer(self.system)

    def quick_tolerance(self):
        """快速公差分析"""
        analyzer = self.get_analyzer()
        try:
            return analyzer.run_analysis()
        finally:
            analyzer.close()

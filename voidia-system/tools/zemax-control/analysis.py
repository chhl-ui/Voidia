"""分析模块
提供 ZOS-API 分析工具封装：MTF、PSF、像差、光线追迹等。
"""


class AnalysisError(Exception):
    """分析异常"""
    pass


class Analysis:
    """分析工具基类"""

    def __init__(self, system, analysis_obj):
        self.system = system
        self.analysis = analysis_obj
        self._analysis_type = analysis_obj.GetType()

    @property
    def name(self):
        """分析名称"""
        for prop in self._analysis_type.GetProperties():
            if prop.Name.lower() == 'name':
                return prop.GetValue(self.analysis)
        return self._analysis_type.Name

    def get_data(self):
        """获取分析数据"""
        return None

    def close(self):
        """关闭分析"""
        try:
            self.analysis.Close()
        except:
            pass


class MTFAnalysis(Analysis):
    """MTF 分析"""

    def __init__(self, system):
        analysis = system.analyses.New_FftMtf()
        super().__init__(system, analysis)
        self.analysis_type_name = 'FFT MTF'

    def get_data(self):
        """获取 MTF 数据"""
        # 通过 I_AnalysisData 获取
        data_prop = self._analysis_type.GetInterface('IAnalysisData')
        if data_prop:
            try:
                data = self.analysis.AnalysisData
                return data
            except:
                pass
        return None


class PSFAnalysis(Analysis):
    """PSF 分析"""

    def __init__(self, system):
        analysis = system.analyses.New_FftPsf()
        super().__init__(system, analysis)
        self.analysis_type_name = 'FFT PSF'

    def get_data(self):
        """获取 PSF 数据"""
        try:
            return self.analysis.AnalysisData
        except:
            return None


class RayFanAnalysis(Analysis):
    """光线扇形分析"""

    def __init__(self, system):
        analysis = system.analyses.New_RayFan()
        super().__init__(system, analysis)
        self.analysis_type_name = 'Ray Fan'


class FieldCurvatureAnalysis(Analysis):
    """场曲分析"""

    def __init__(self, system):
        analysis = system.analyses.New_FieldCurvatureAndDistortion()
        super().__init__(system, analysis)
        self.analysis_type_name = 'Field Curvature'


class SpotAnalysis(Analysis):
    """光斑分析"""

    def __init__(self, system):
        analysis = system.analyses.New_StandardSpot()
        super().__init__(system, analysis)
        self.analysis_type_name = 'Standard Spot'


class AnalysisManager:
    """分析管理器"""

    def __init__(self, system):
        self.system = system
        self.active_analyses = []

    def create_mtf(self):
        """创建 MTF 分析"""
        analysis = MTFAnalysis(self.system)
        self.active_analyses.append(analysis)
        return analysis

    def create_psf(self):
        """创建 PSF 分析"""
        analysis = PSFAnalysis(self.system)
        self.active_analyses.append(analysis)
        return analysis

    def create_ray_fan(self):
        """创建光线扇形分析"""
        analysis = RayFanAnalysis(self.system)
        self.active_analyses.append(analysis)
        return analysis

    def create_field_curvature(self):
        """创建场曲分析"""
        analysis = FieldCurvatureAnalysis(self.system)
        self.active_analyses.append(analysis)
        return analysis

    def create_spot(self):
        """创建光斑分析"""
        analysis = SpotAnalysis(self.system)
        self.active_analyses.append(analysis)
        return analysis

    def close_all(self):
        """关闭所有分析"""
        for analysis in self.active_analyses:
            analysis.close()
        self.active_analyses = []
        # I_Analyses 没有 CloseAllAnalyses，逐个关闭
        for i in range(self.system.analyses.NumberOfAnalyses - 1, -1, -1):
            try:
                self.system.analyses.CloseAnalysis(i)
            except:
                pass
        return True

    def get_analysis_at(self, index):
        """获取指定索引的分析"""
        return self.system.analyses.Get_AnalysisAtIndex(index)

"""镜头目录和材料目录
封装 Lens Catalogs 和 Materials Catalog 工具。
"""


class CatalogError(Exception):
    """目录异常"""
    pass


class LensCatalogTool:
    """镜头目录工具"""

    def __init__(self, system):
        self.system = system
        self.tool = system.tools.OpenLensCatalogs()
        self._tool_type = self.tool.GetType()

    @property
    def is_running(self):
        return self.tool.IsRunning

    @property
    def status(self):
        return self.tool.Status

    def get_catalogs(self):
        """获取目录列表"""
        try:
            return self.tool.GetCatalogs()
        except Exception as e:
            raise CatalogError(f"获取目录失败: {e}")

    def search_lens(self, name=""):
        """
        搜索镜头

        Args:
            name: 镜头名称

        Returns:
            搜索结果
        """
        try:
            return self.tool.Search(name)
        except Exception as e:
            raise CatalogError(f"搜索镜头失败: {e}")

    def load_lens(self, catalog_name, lens_name):
        """
        加载镜头到系统

        Args:
            catalog_name: 目录名
            lens_name: 镜头名

        Returns:
            是否成功
        """
        try:
            return self.tool.LoadLens(catalog_name, lens_name)
        except Exception as e:
            raise CatalogError(f"加载镜头失败: {e}")

    def run(self, wait=True):
        """执行"""
        try:
            if wait:
                return self.tool.RunAndWaitForCompletion()
            return self.tool.Run()
        except Exception as e:
            raise CatalogError(f"执行失败: {e}")

    def cancel(self):
        """取消"""
        return self.tool.Cancel()

    def close(self):
        """关闭工具"""
        return self.tool.Close()


class MaterialCatalogTool:
    """材料目录工具"""

    def __init__(self, system):
        self.system = system
        self.tool = system.tools.OpenMaterialsCatalog()
        self._tool_type = self.tool.GetType()

    @property
    def is_running(self):
        return self.tool.IsRunning

    @property
    def status(self):
        return self.tool.Status

    def get_materials(self):
        """获取材料列表"""
        try:
            return self.tool.GetMaterials()
        except Exception as e:
            raise CatalogError(f"获取材料失败: {e}")

    def search_material(self, name=""):
        """
        搜索材料

        Args:
            name: 材料名称

        Returns:
            搜索结果
        """
        try:
            return self.tool.Search(name)
        except Exception as e:
            raise CatalogError(f"搜索材料失败: {e}")

    def run(self, wait=True):
        """执行"""
        try:
            if wait:
                return self.tool.RunAndWaitForCompletion()
            return self.tool.Run()
        except Exception as e:
            raise CatalogError(f"执行失败: {e}")

    def cancel(self):
        """取消"""
        return self.tool.Cancel()

    def close(self):
        """关闭工具"""
        return self.tool.Close()


class CatalogManager:
    """目录管理器"""

    def __init__(self, system):
        self.system = system

    def get_lens_catalog(self):
        """获取镜头目录工具"""
        return LensCatalogTool(self.system)

    def get_material_catalog(self):
        """获取材料目录工具"""
        return MaterialCatalogTool(self.system)

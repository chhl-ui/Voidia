"""镜头库管理
提供镜头库浏览、筛选、加载功能。
"""

import os
import glob


class ZemaxLibrary:
    """Zemax 镜头库"""

    def __init__(self, path):
        """
        初始化镜头库

        Args:
            path: 镜头库路径
        """
        self.path = path
        self.lenses = []
        self._scan()

    def _scan(self):
        """扫描镜头库"""
        if not os.path.exists(self.path):
            raise Exception(f"镜头库路径不存在: {self.path}")

        # 查找所有 .zmx 文件
        zmx_files = glob.glob(os.path.join(self.path, "**", "*.zmx"), recursive=True)
        zmx_files += glob.glob(os.path.join(self.path, "**", "*.ZMX"), recursive=True)

        for file_path in zmx_files:
            self.lenses.append({
                "path": file_path,
                "name": os.path.basename(file_path),
                "size": os.path.getsize(file_path),
                "category": self._get_category(file_path),
            })

    def _get_category(self, file_path):
        """获取镜头分类（根据文件名前缀）"""
        name = os.path.basename(file_path)
        prefix = name.split("_")[0]
        return prefix

    def list_lenses(self, category=None):
        """
        列出镜头

        Args:
            category: 分类筛选，None 表示全部

        Returns:
            镜头列表
        """
        if category:
            return [l for l in self.lenses if l["category"] == category]
        return self.lenses

    def get_lens(self, path):
        """获取镜头信息"""
        for lens in self.lenses:
            if lens["path"] == path:
                return lens
        return None

    def load_lens(self, path):
        """
        加载镜头

        Args:
            path: 镜头文件路径

        Returns:
            系统对象
        """
        from .connection import ZemaxConnection

        conn = ZemaxConnection()
        conn.connect()
        system = conn.load_system(path)
        return system

    def load_lens_by_name(self, name):
        """
        按名称加载镜头

        Args:
            name: 镜头文件名

        Returns:
            系统对象
        """
        for lens in self.lenses:
            if lens["name"] == name:
                return self.load_lens(lens["path"])
        return None

    def load_lens_by_category(self, category, index=0):
        """
        按分类加载镜头

        Args:
            category: 分类
            index: 索引

        Returns:
            系统对象
        """
        lenses = self.list_lenses(category)
        if index >= len(lenses):
            raise Exception(f"分类 {category} 没有第 {index} 个镜头")
        return self.load_lens(lenses[index]["path"])
